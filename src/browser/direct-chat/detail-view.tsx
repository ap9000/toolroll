import { NAME_WORDS, plainLines, secretCommand } from "../../secret-shapes.js";
import { keepText, keptText, mayHoldSecret } from "../kept-text.js";
import { SecretCard, type Card } from "./secret-card.js";
import { CARD_LATE, cutSecret, inDraft, PastedSecret, postChat, SecretName, type Pasted } from "./secret-entry.js";
/**
 * Direct Chat detail view (/direct-chats/<id>), built on the Lead chat's visual language and shared components:
 * - Message / MessageContent (ui/conversation.tsx), ReplyBlocks (via markdown.tsx), WorkFold / LiveRow (lead-work.tsx)
 * - Live updates over the existing direct-chat:<id> SSE room (live.ts) without full reloads
 * - Auto-scrolling transcript that opens at the latest message and shows "Jump to latest" when scrolled up
 * - Lead-style rounded composer with auto-grow, Return-to-send / Shift-Return newline, Send <-> Stop, follow-up queueing,
 *   paste/drop/file upload to POST /engine/direct-chats/<id>/attachments, and a quiet inline Agent · Model · Effort pill
 * - Quiet header with Usage popover, Changes side panel toggle, and Ship / Keep branch review actions
 */
import {
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent,
  type ComponentType,
  type DragEvent,
  type FormEvent,
  type KeyboardEvent,
} from "react";
import { termsOf } from "../../design/kit.js";
import type { DirectChatTerminalPaneProps } from "../direct-chat-terminal.js";
import { recordEdit, restoreHistory, undoKey, type TextDraft } from "../draft-history.js";
import { DIRECT_CHAT_TERMINAL_URL, filterDirectChatSlashCommands, formatDirectChatContextMeter, type DirectChatSlashCommand } from "../../agent-thread/slash-commands.js";
import { useLiveRoom } from "../live.js";
import { keyed } from "../mutation-key.js";
import { patchIndex } from "../reply-diff.js";
import { returnSends } from "../return-sends.js";
import { useTurnEscape } from "../turn-escape.js";
import { formatAttachmentBytes } from "../chat-attachments.js";
import { Message, MessageContent } from "../ui/conversation.js";
import { FormToken, LocalStepUpContext, Passwordless, PostForm, cn } from "../ui/index.js";
import { KActs, KButton, KIcon, KInput, KNotice, KOverlay, KSeg, RowStatusGlyph } from "../ui/kit/index.js";
import { composerSync, composerWatch, installKitBehavior } from "../ui/kit/behavior.js";
import type {
  BrowserDirectChatArtifact,
  BrowserDirectChatDetailView,
  BrowserDirectChatTimelineEntry,
  BrowserDirectChatTool,
  BrowserSessionViewState,
} from "../views/extra-types.js";
import { AgentFace } from "./agent-face.js";
import { AttachedPages } from "../canvas/attached.js";
import { ChangesPanel } from "./changes-panel.js";
import { DirectChatScroll } from "./chat-scroll.js";
import { DirectChatHarnessPicker, DirectChatProviderFix } from "./harness-picker.js";
import {
  DIRECT_ATTACHMENT_ACCEPT,
  HEX32_RE,
  agentLabel,
  capacityProblem,
  chatAgentsOf,
  composeDirectChatPrompt,
  directDraftKey,
  directPrompt,
  formatTokenCount,
  formatToolStep,
  isImageAttachment,
  isTrustedArtifactUrl,
  isWebSearchTool,
  makeHex32RequestId,
  parseUserPromptAttachments,
  pendingPromptHeadline,
  uploadDirectChatAttachment,
  validateDirectChatFile,
  type DirectChatTurnItem,
  type UploadedDirectAttachment,
} from "./helpers.js";
import { changeChat } from "./turbo-api.js";
import { HeaderPopover, TurboHeader, useTurboControl } from "./turbo-header.js";
import { TurnWork } from "./turn-work.js";

const STATUS_WORDS: Record<string, string> = {
  completed: "Finished",
  failed: "Failed",
  interrupted: "Stopped",
  stopped: "Stopped",
  running: "Working",
  queued: "Waiting",
};
const STOPPED_ANSWER = "You stopped this answer.";
const DIFF_SHOWN = 200_000;

type PendingUpload = {
  tempId: string;
  filename: string;
  mimeType: string;
  byteSize: number;
  previewUrl?: string;
};

type EngineDetailPayload = {
  guardrails?: BrowserDirectChatDetailView["guardrails"];
  thread?: {
    title?: string;
    provider?: string;
    pickerProvider?: string;
    providerLabel?: string;
    modelId?: string;
    effort?: string | null;
    running?: boolean;
    usage?: BrowserDirectChatDetailView["usage"];
  };
  turns?: Array<{
    secretCard?: Card;
    id: string;
    requestId?: string | null;
    userPrompt: string;
    switchedFromProvider?: string | null;
    status: "running" | "completed" | "stopped" | "failed" | "interrupted";
    assistantText: string;
    errorText: string | null;
    failedPatch?: string;
    createdAt?: string;
    finishedAt?: string | null;
    tools?: BrowserDirectChatTool[];
    timeline?: BrowserDirectChatTimelineEntry[];
    artifacts?: BrowserDirectChatArtifact[];
    liveActivity?: string | null;
  }>;
  attachments?: BrowserDirectChatArtifact[];
  slashCommands?: BrowserDirectChatDetailView["slashCommands"];
  arrived?: string[];
  ships?: Array<{
    mode: "ship" | "keep-branch";
    branch: string;
    state: string;
    taskId: string | null;
  }>;
  diff?: {
    changedFiles?: string[];
    diffText?: string;
    unread?: boolean;
  };
  queuedSwitch?: {
    provider: string;
    pickerProvider?: string;
    providerLabel?: string;
    modelId: string;
    effort: string | null;
    held?: string | null;
  } | null;
  queuedFollowUp?: {
    requestId?: string;
    prompt: string;
    queuedAt: string;
    held?: string | null;
    removeAction?: string | null;
  } | null;
  sessionView?: BrowserSessionViewState | null;
};

function mergeEngineDetail(
  prev: BrowserDirectChatDetailView,
  data: EngineDetailPayload,
): BrowserDirectChatDetailView {
  const agents = chatAgentsOf(prev.agents, prev.models ?? []);
  const thread = data.thread;
  const nextProvider = thread?.provider ?? prev.provider ?? "claude";
  const nextProviderLabel = thread?.providerLabel ?? agentLabel(agents, nextProvider);

  const rawTurns = data.turns ?? [];
  const turnProviders: string[] = Array.from({ length: rawTurns.length }, () => nextProvider);
  let cursor = nextProvider;
  for (let i = rawTurns.length - 1; i >= 0; i -= 1) {
    turnProviders[i] = cursor;
    const from = rawTurns[i]?.switchedFromProvider ?? null;
    if (from) cursor = from;
  }

  const prevTurnById = new Map(prev.turns.map(t => [t.id, t] as const));
  const nextTurns: DirectChatTurnItem[] = data.turns === undefined ? prev.turns : rawTurns.map((t, idx) => {
    const old = prevTurnById.get(t.id);
    const provider = turnProviders[idx] ?? nextProvider;
    const tools = t.tools ?? [];
    const searches = tools.filter(one => isWebSearchTool(one.name)).map(one => formatToolStep(one, false)).slice(0, 20);
    return {
      id: t.id,
      ...(t.secretCard ? { secretCard: t.secretCard } : {}),
      status: t.status,
      statusLabel: STATUS_WORDS[t.status] ?? t.status,
      requestId: t.requestId ?? old?.requestId ?? null,
      userPrompt: t.userPrompt,
      assistantText: t.assistantText,
      errorText: t.errorText,
      ...(t.failedPatch ? { failedPatch: t.failedPatch } : {}),
      tools,
      searches,
      ...(t.timeline !== undefined ? { timeline: t.timeline } : old?.timeline !== undefined ? { timeline: old.timeline } : {}),
      artifacts: t.artifacts ?? old?.artifacts ?? [],
      liveActivity: t.liveActivity ?? (t.status === "running" ? old?.liveActivity ?? null : null),
      ...(t.createdAt !== undefined ? { createdAt: t.createdAt } : old?.createdAt !== undefined ? { createdAt: old.createdAt } : {}),
      finishedAt: t.finishedAt ?? null,
      provider,
      providerLabel: agentLabel(agents, provider),
      switchedFromProvider: t.switchedFromProvider ?? null,
      switchedFromLabel: t.switchedFromProvider ? agentLabel(agents, t.switchedFromProvider) : null,
    };
  });

  const rawDiffText = data.diff?.diffText ?? prev.diff.diffText;
  const truncated = rawDiffText.length > DIFF_SHOWN;
  const nextDiff = data.diff === undefined ? prev.diff : {
    unread: data.diff.unread === true,
    changedFiles: data.diff.changedFiles ?? [],
    diffText: truncated ? rawDiffText.slice(0, DIFF_SHOWN) : rawDiffText,
    truncated,
  };

  const nextShips = data.ships === undefined ? prev.ships : data.ships.map(s => {
    const existing = prev.ships.find(one => one.branch === s.branch && one.mode === s.mode && one.state === s.state);
    return {
      mode: s.mode,
      branch: s.branch,
      state: s.state,
      taskId: s.taskId,
      mergeCommand: existing?.mergeCommand ?? null,
      unsafeFolderNote: existing?.unsafeFolderNote ?? null,
    };
  });

  const nextQueuedSwitch = data.queuedSwitch === undefined
    ? prev.queuedSwitch ?? null
    : data.queuedSwitch === null
      ? null
      : {
          provider: data.queuedSwitch.provider,
          ...(data.queuedSwitch.pickerProvider ? { pickerProvider: data.queuedSwitch.pickerProvider } : {}),
          providerLabel: data.queuedSwitch.providerLabel ?? agentLabel(agents, data.queuedSwitch.provider),
          modelId: data.queuedSwitch.modelId,
          effort: data.queuedSwitch.effort,
          ...(data.queuedSwitch.held ? { held: data.queuedSwitch.held } : {}),
        };

  const nextPickerProvider = thread?.pickerProvider ?? prev.pickerProvider;
  const nextEffort = thread?.effort !== undefined ? thread.effort : prev.effort;
  const nextUsage = thread?.usage !== undefined ? thread.usage : prev.usage;
  const nextAttachments = data.attachments ?? prev.attachments;
  const nextQueuedFollowUp = data.queuedFollowUp !== undefined ? data.queuedFollowUp : prev.queuedFollowUp;
  const nextSessionView = "sessionView" in data ? (data.sessionView ?? null) : prev.sessionView;
  const nextSlashCommands = data.slashCommands ?? prev.slashCommands;

  return {
    ...prev,
    guardrails: data.guardrails ?? null,
    title: thread?.title || prev.title,
    provider: nextProvider,
    ...(nextPickerProvider !== undefined ? { pickerProvider: nextPickerProvider } : {}),
    providerLabel: nextProviderLabel,
    modelId: thread?.modelId ?? prev.modelId,
    ...(nextEffort !== undefined ? { effort: nextEffort } : {}),
    running: thread?.running ?? prev.running,
    ...(nextUsage !== undefined ? { usage: nextUsage } : {}),
    ...(nextAttachments !== undefined ? { attachments: nextAttachments } : {}),
    turns: nextTurns,
    diff: nextDiff,
    ships: nextShips,
    queuedSwitch: nextQueuedSwitch,
    ...(data.arrived ? { arrived: data.arrived } : {}),
    ...(nextQueuedFollowUp !== undefined ? { queuedFollowUp: nextQueuedFollowUp } : {}),
    ...(nextSlashCommands !== undefined ? { slashCommands: nextSlashCommands } : {}),
    ...(nextSessionView !== undefined ? { sessionView: nextSessionView } : {}),
  };
}

function UserMessageBubble({
  prompt,
  attachments,
  waiting = false,
  dataAttrs,
  delivery,
}: {
  prompt: string;
  attachments: readonly BrowserDirectChatArtifact[];
  waiting?: boolean;
  dataAttrs?: Record<string, string | undefined>;
  delivery?: React.ReactNode;
}) {
  const parsed = useMemo(() => parseUserPromptAttachments(prompt, attachments), [prompt, attachments]);
  const images = parsed.attachments.filter(a => a.isImage && a.url !== null);
  const files = parsed.attachments.filter(a => !a.isImage || a.url === null);

  return (
    <Message from="user" className={cn("lc-msg lc-you dc-user-msg", waiting && "lc-waiting")} aria-label="You" {...dataAttrs}>
      {files.length > 0 && (
        <ul className="lc-msg-files" aria-label="Attachments" data-direct-chat-message-files="">
          {files.map(file => (
            <li key={file.id} className="lc-msg-file">
              <span className="lc-msg-file-name" title={file.filename}>{file.filename}</span>
              {file.byteSize !== null && <span className="lc-msg-file-size">{formatAttachmentBytes(file.byteSize)}</span>}
            </li>
          ))}
        </ul>
      )}
      {(images.length > 0 || parsed.text !== "") && (
        <MessageContent className="lc-bubble dc-bubble">
          {images.length > 0 && (
            <div className={cn("dc-sent-images", images.length > 1 && "dc-sent-images--grid")} data-direct-chat-sent-images="">
              {images.map(img => (
                <a key={img.id} href={img.url!} target="_blank" rel="noopener noreferrer" className="dc-sent-img-link" title={img.filename}>
                  <img src={img.url!} alt={img.filename} className="dc-sent-img" loading="lazy" />
                </a>
              ))}
            </div>
          )}
          {parsed.text !== "" && <p className="dc-user-text">{parsed.text}</p>}
        </MessageContent>
      )}
      {delivery}
    </Message>
  );
}

function TurnArtifacts({ artifacts }: { artifacts: readonly BrowserDirectChatArtifact[] }) {
  const images = artifacts.filter(a => a.kind === "output" && isTrustedArtifactUrl(a.url) && isImageAttachment(a.mimeType, a.filename));
  if (images.length === 0) return null;
  return (
    <div className="dc-turn-artifacts" data-direct-chat-artifacts="">
      {images.map(img => (
        <a key={img.id} href={img.url} target="_blank" rel="noopener noreferrer" className="dc-artifact-link" title={img.filename}>
          <img src={img.url} alt={img.filename} className="dc-artifact-img" loading="lazy" />
        </a>
      ))}
    </div>
  );
}

function DirectChatTerminalPasswordPopover({
  trigger,
  error,
  busy,
  onClose,
  onSubmit,
}: {
  trigger: HTMLElement | null;
  error: string | null;
  busy: boolean;
  onClose: () => void;
  onSubmit: (event: FormEvent<HTMLFormElement>) => void;
}) {
  const passwordFieldId = useId();
  return (
    <KOverlay
      kind="popover"
      title="Confirm with your password"
      trigger={trigger}
      onClose={onClose}
    >
      <p className="k-pop-terms">Open Claude Code in this chat's isolated copy.</p>
      <form className="k-field" onSubmit={onSubmit}>
        <label className="k-label" htmlFor={passwordFieldId}>Your password</label>
        <KInput
          id={passwordFieldId}
          type="password"
          name="token"
          autoComplete="current-password"
          required
          autoFocus
          aria-describedby={`${passwordFieldId}-err`}
          aria-invalid={error ? true : undefined}
        />
        <span className="k-err" id={`${passwordFieldId}-err`} role="alert">{error ?? ""}</span>
        <KActs>
          <KButton type="submit" variant="primary" label="Open terminal" busy={busy ? "Opening…" : false} />
          <KButton variant="ghost" label="Cancel" data-k-close="" />
        </KActs>
      </form>
      <p className="k-pop-foot k-note">{termsOf("step-up", { passwordless: false, remembered: false })}</p>
    </KOverlay>
  );
}

/** Per-turn Rewind (conversation / files / both) and Fork. Rewinding the conversation removes the later turns, so each
 * action asks once before it runs. */
function TurnHistoryActions({ threadId, turnId, csrf, last }: { threadId: string; turnId: string; csrf: string; last: boolean }) {
  const [armed, setArmed] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  async function run(action: "rewind" | "fork", mode?: string) {
    const key = mode ?? action;
    if (armed !== key) { setArmed(key); setProblem(null); return; }
    setBusy(true);
    try {
      const body = new URLSearchParams({ csrf, turnId, ...(mode === undefined ? {} : { mode }) });
      const res = await fetch(`/engine/direct-chats/${encodeURIComponent(threadId)}/${action}`, {
        method: "POST", headers: keyed({ "content-type": "application/x-www-form-urlencoded", accept: "application/json" }), body,
      });
      const data = await res.json().catch(() => ({})) as { ok?: boolean; error?: string; threadId?: string };
      if (!res.ok || !data.ok) { setProblem(data.error ?? "That didn't work. Refresh and try again."); setArmed(null); return; }
      if (action === "fork" && data.threadId) window.location.assign(`/direct-chats/${encodeURIComponent(data.threadId)}`);
      else window.location.reload();
    } catch {
      setProblem("Could not reach the Toolroll console.");
      setArmed(null);
    } finally {
      setBusy(false);
    }
  }
  const tap = { minHeight: 44, minWidth: 44 } as const;
  const choices: Array<[string, string, "rewind" | "fork", string | undefined]> = [
    ["conversation", "Rewind chat", "rewind", "conversation"],
    ["files", "Rewind files", "rewind", "files"],
    ["both", "Rewind both", "rewind", "both"],
    ["fork", "Fork", "fork", undefined],
  ];
  return (
    <div className="k-note" data-direct-chat-turn-actions={turnId}>
      <KActs>
        {choices.filter(([key]) => !(last && key !== "fork" && key !== "files")).map(([key, label, action, mode]) => (
          <KButton key={key} type="button" style={tap} disabled={busy} label={armed === key ? `Confirm: ${label}` : label} onClick={() => { void run(action, mode); }} />
        ))}
      </KActs>
      {armed !== null && problem === null && <p role="status">{armed === "fork" ? "Press again to start a new chat from this reply." : armed === "files" ? "Press again to restore the files to this reply." : "Press again to remove every later turn."}</p>}
      {problem !== null && <KNotice>{problem}</KNotice>}
    </div>
  );
}

export function DirectChatDetail({ view }: { view: BrowserDirectChatDetailView }) {
  const csrf = useContext(FormToken);
  const passwordless = useContext(Passwordless);
  const localStepUp = useContext(LocalStepUpContext);
  const [state, setState] = useState<BrowserDirectChatDetailView>(view);
  const [hydrated, setHydrated] = useState(false);
  const [changesOpen, setChangesOpen] = useState(view.reviewAgain);
  const [connectionNotice, setConnectionNotice] = useState<string | null>(null);
  const [activeView, setActiveView] = useState<"chat" | "terminal">("chat");
  const [mountedTerminalId, setMountedTerminalId] = useState<string | null>(
    view.sessionView?.open && view.sessionView.terminalId ? view.sessionView.terminalId : null,
  );
  const [TerminalPane, setTerminalPane] = useState<ComponentType<DirectChatTerminalPaneProps> | null>(null);
  const [waitingToOpenTerminal, setWaitingToOpenTerminal] = useState(false);
  const [startingTerminal, setStartingTerminal] = useState(false);
  const [terminalError, setTerminalError] = useState<string | null>(null);
  const [passwordDialog, setPasswordDialog] = useState<{ trigger: HTMLElement; error: string | null } | null>(null);

  const models = state.models ?? [];
  const agents = useMemo(() => chatAgentsOf(state.agents, models), [state.agents, models]);
  const paths = useMemo(() => patchIndex(state.diff.diffText), [state.diff.diffText]);

  const activeProvider = state.pickerProvider ?? state.provider ?? "claude";
  const initialQueued = state.queuedSwitch ?? null;
  const [selectedProvider, setSelectedProvider] = useState<string>(initialQueued?.pickerProvider ?? initialQueued?.provider ?? activeProvider);
  const [selectedModel, setSelectedModel] = useState(initialQueued?.modelId ?? state.modelId);
  const [selectedEffort, setSelectedEffort] = useState(initialQueued?.effort ?? state.effort ?? "high");
  const [queuedSwitch, setQueuedSwitch] = useState(initialQueued);
  const [switchStatus, setSwitchStatus] = useState<string | null>(null);
  const [switchError, setSwitchError] = useState<string | null>(null);
  const [switching, setSwitching] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [queuing, setQueuing] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);
  const [attachError, setAttachError] = useState<string | null>(null);
  const [uploadedFiles, setUploadedFiles] = useState<UploadedDirectAttachment[]>([]);
  const [pendingUploads, setPendingUploads] = useState<PendingUpload[]>([]);
  const [dragging, setDragging] = useState(false);
  const [removingQueue, setRemovingQueue] = useState(false);

  const dragDepthRef = useRef(0);
  const uploadSeqRef = useRef(0);
  const cancelledUploadsRef = useRef<Set<string>>(new Set());
  const previewUrlsRef = useRef<Set<string>>(new Set());
  const formRef = useRef<HTMLFormElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const diffRef = useRef<HTMLPreElement>(null);
  const segWrapRef = useRef<HTMLDivElement>(null);
  const chatScrollTopRef = useRef<number | null>(null);
  const startAbortRef = useRef<AbortController | null>(null);
  const prevThreadIdRef = useRef(view.id);

  // Draft with sessionStorage persistence and undo/redo (preserves direct-chat.test.ts and app-e2e.mjs).
  const draftKey = directDraftKey(state.id);
  const [draft, setDraft] = useState<TextDraft>({ text: "" });
  const [slashDismissed, setSlashDismissed] = useState(false);
  const [slashIndex, setSlashIndex] = useState(0);
  const [terminalHint, setTerminalHint] = useState<DirectChatSlashCommand | null>(null);
  const placed = useRef<string[]>([]);
  const [pasted, setPasted] = useState<{ found: Pasted; sent: string; request: string } | null>(null);
  const [opened, setOpened] = useState<{ turn: string; value: string; leaves?: { from: string; rest: string; name: string | null } } | null>(null);
  /** Sent, and nobody said whether it arrived. The same words go again under the same id, so they can't arrive twice. */
  const unanswered = useRef<{ prompt: string; request: string } | null>(null);
  const sending = useRef<string | null>(null);
  const cardLate = useRef(false);
  const commentYes = useRef<{ request: string; sendAnyway: string }>(null);
  const slashMenuRef = useRef<HTMLDivElement>(null);
  const sizedRef = useRef(false);

  useEffect(() => {
    setHydrated(true);
    installKitBehavior();
  }, []);

  // Revoke any object URLs created for image previews on unmount.
  useEffect(() => () => {
    for (const url of previewUrlsRef.current) {
      try { URL.revokeObjectURL(url); } catch { /* ignore */ }
    }
    previewUrlsRef.current.clear();
  }, []);

  // Sync local state when server view prop changes (navigation or prop update in tests).
  useEffect(() => {
    setState(view);
    const nextActive = view.pickerProvider ?? view.provider ?? "claude";
    const nextQueued = view.queuedSwitch ?? null;
    setSelectedProvider(nextQueued?.pickerProvider ?? nextQueued?.provider ?? nextActive);
    setSelectedModel(nextQueued?.modelId ?? view.modelId);
    setSelectedEffort(nextQueued?.effort ?? view.effort ?? "high");
    setQueuedSwitch(nextQueued);
    setSwitchStatus(null);
    setSwitchError(null);
    setSendError(null);
    setTerminalError(null);
    if (prevThreadIdRef.current !== view.id) {
      prevThreadIdRef.current = view.id;
      setActiveView("chat");
      setPasted(null);
      setOpened(null);
      cardLate.current = false;
      setWaitingToOpenTerminal(false);
      setPasswordDialog(null);
      setMountedTerminalId(view.sessionView?.open && view.sessionView.terminalId ? view.sessionView.terminalId : null);
    } else if (view.sessionView?.open && view.sessionView.terminalId) {
      setMountedTerminalId(view.sessionView.terminalId);
    } else if (view.sessionView && !view.sessionView.open) {
      setMountedTerminalId(null);
      setActiveView(prev => (prev === "terminal" ? "chat" : prev));
    }
    if (!view.running) setStopping(false);
    if (view.reviewAgain) setChangesOpen(true);
  }, [view]);

  // Restore draft from sessionStorage and clear once the submitted request appears in turns.
  useEffect(() => {
    try {
      // The chat has it, so the same words typed later are a new message.
      const arrived = (id: string) => id !== sending.current && (state.arrived?.includes(id) === true || state.turns.some(t => t.requestId === id));
      if (unanswered.current && arrived(unanswered.current.request)) unanswered.current = null;
      const row = keptText(draftKey) as (TextDraft & { submitted?: string; submittedPrompt?: string }) | null;
      if (typeof row?.text !== "string" || row.text.length > 20000) return;
      // A turn can hold other messages too. One with the same id and other words isn't this message.
      const turn = state.turns.find(t => t.requestId === row.submitted);
      const said = (words: string) => !turn || `\n\n${directPrompt(turn.userPrompt)}\n\n`.includes(`\n\n${directPrompt(words)}\n\n`);
      if (row.submitted && arrived(row.submitted) && (said(row.text) || said(row.submittedPrompt ?? row.text))) {
        keepText(draftKey, null);
        setDraft({ text: "" });
      } else {
        setDraft({ text: row.text, ...restoreHistory(row, 20000) });
        if (row.submitted && !arrived(row.submitted)) unanswered.current = { prompt: row.submittedPrompt ?? row.text, request: row.submitted };
      }
    } catch { /* Keep the in-memory draft. */ }
  }, [draftKey, state.turns, state.arrived]);

  const saveDraft = useCallback((next: TextDraft) => {
    setDraft(next);
    setPasted(null);
    if (next.text === "") placed.current = [];
    try { keepText(draftKey, next); } catch { /* Keep the in-memory draft. */ }
  }, [draftKey]);

  // Slash-command menu: opens while the draft is just "/" plus a command name being typed.
  const slashCatalog = state.slashCommands ?? [];
  const slashQuery = !slashDismissed && slashCatalog.length > 0 && /^\/[^\s]*$/.test(draft.text) ? draft.text.slice(1) : null;
  const slashMatches = useMemo(
    () => slashQuery === null ? [] : filterDirectChatSlashCommands(slashCatalog, slashQuery),
    [slashCatalog, slashQuery],
  );
  const slashMenuOpen = slashQuery !== null && slashMatches.length > 0;
  const slashSafeIndex = slashMenuOpen ? Math.min(slashIndex, slashMatches.length - 1) : 0;
  // Keep the keyboard-highlighted option visible when the list is taller than the menu.
  useEffect(() => {
    if (!slashMenuOpen) return;
    slashMenuRef.current?.querySelector<HTMLElement>('[aria-selected="true"]')?.scrollIntoView({ block: "nearest" });
  }, [slashMenuOpen, slashSafeIndex]);

  function pickSlashCommand(cmd: DirectChatSlashCommand) {
    const nextText = cmd.opensInTerminal ? `/${cmd.name}` : `/${cmd.name} `;
    saveDraft(recordEdit(draft, nextText));
    setSlashDismissed(true);
    setSlashIndex(0);
    setTerminalHint(cmd.opensInTerminal ? cmd : null);
    const el = textareaRef.current;
    if (el) {
      el.focus();
      requestAnimationFrame(() => el.setSelectionRange(nextText.length, nextText.length));
    }
  }

  useLayoutEffect(() => {
    const node = textareaRef.current;
    if (!node) return;
    if (sizedRef.current) composerSync(node);
    else composerWatch(node);
    sizedRef.current = true;
  }, [draft.text, uploadedFiles.length, pendingUploads.length]);

  // Live refresh against GET /engine/direct-chats/<id>, coalesced so SSE bursts stay crisp.
  const refreshSeqRef = useRef(0);
  const inFlightRef = useRef(false);
  const pendingRefreshRef = useRef(false);
  const refreshAbortRef = useRef<AbortController | null>(null);
  const selectedUnreadyRef = useRef(false);

  const selectedUnready = agents.find(a => a.id === selectedProvider)?.ready === false;
  selectedUnreadyRef.current = selectedUnready;

  const refreshDetail = useCallback(async () => {
    if (!HEX32_RE.test(state.id)) return;
    if (inFlightRef.current) {
      pendingRefreshRef.current = true;
      return;
    }
    inFlightRef.current = true;
    const seq = ++refreshSeqRef.current;
    const controller = new AbortController();
    refreshAbortRef.current = controller;
    try {
      const res = await fetch(`/engine/direct-chats/${encodeURIComponent(state.id)}?inline=1&queue=1`, {
        credentials: "same-origin",
        cache: "no-store",
        headers: { accept: "application/json" },
        signal: controller.signal,
      });
      if (!res.ok) throw Error();
      const payload = await res.json() as EngineDetailPayload;
      if (controller.signal.aborted || seq !== refreshSeqRef.current) return;
      setConnectionNotice(null);
      setState(prev => {
        const merged = mergeEngineDetail(prev, payload);
        if (!merged.running) setStopping(false);
        setQueuedSwitch(merged.queuedSwitch ?? null);
        if (!selectedUnreadyRef.current && merged.queuedSwitch == null) {
          const p = merged.pickerProvider ?? merged.provider ?? "claude";
          setSelectedProvider(p);
          setSelectedModel(merged.modelId);
          setSelectedEffort(merged.effort ?? "high");
        }
        const nextSv = merged.sessionView ?? null;
        if (nextSv?.open && nextSv.terminalId) {
          setMountedTerminalId(nextSv.terminalId);
        } else if (nextSv && !nextSv.open) {
          setMountedTerminalId(null);
          setActiveView(v => (v === "terminal" ? "chat" : v));
        }
        return merged;
      });
    } catch {
      // Keep current view; the next live event or fallback poll retries.
      if (cardLate.current) setSendError(CARD_LATE);
    } finally {
      inFlightRef.current = false;
      if (pendingRefreshRef.current) {
        pendingRefreshRef.current = false;
        void refreshDetail();
      }
    }
  }, [state.id]);

  useEffect(() => () => {
    refreshAbortRef.current?.abort();
    startAbortRef.current?.abort();
  }, [state.id]);

  useEffect(() => {
    if (mountedTerminalId === null || TerminalPane !== null) return;
    let alive = true;
    void import("../direct-chat-terminal.js")
      .then(mod => { if (alive) setTerminalPane(() => mod.DirectChatTerminalPane); })
      .catch(() => { if (alive) setTerminalError("Couldn't load the terminal view. Refresh and try again."); });
    return () => { alive = false; };
  }, [mountedTerminalId, TerminalPane]);

  const sessionView = state.sessionView ?? null;
  const terminalOpen = sessionView?.open === true;
  const pendingPrompt = sessionView?.pendingPrompt ?? null;
  const showSwitchControl = sessionView !== null && !state.isLegacy;
  const showWaitingSwitch = waitingToOpenTerminal || sessionView?.switchingToTerminal === true;
  const offersTerminal = sessionView?.views.includes("terminal") === true;
  const terminalDisabled = sessionView !== null && !offersTerminal;
  const terminalHelp = terminalDisabled
    ? (sessionView?.terminalUnavailableReason ?? "Terminal view isn't available for this chat.")
    : "Switch between Chat and Terminal (⌘T)";

  const saveChatScroll = useCallback(() => {
    const body = document.querySelector<HTMLElement>("[data-direct-chat-scroll-body]");
    chatScrollTopRef.current = body ? body.scrollTop : null;
  }, []);

  const switchToChat = useCallback(() => {
    setActiveView("chat");
    requestAnimationFrame(() => {
      const body = document.querySelector<HTMLElement>("[data-direct-chat-scroll-body]");
      if (body && chatScrollTopRef.current !== null) body.scrollTop = chatScrollTopRef.current;
    });
    void refreshDetail();
  }, [refreshDetail]);

  const postStartTerminal = useCallback(async (password: string): Promise<{ ok: boolean; waiting?: boolean; needPassword?: boolean; error?: string }> => {
    setStartingTerminal(true);
    setTerminalError(null);
    const controller = new AbortController();
    startAbortRef.current = controller;
    try {
      const response = await fetch("/term/start", {
        method: "POST",
        headers: keyed({ accept: "application/json" }),
        credentials: "same-origin",
        signal: controller.signal,
        body: new URLSearchParams({ csrf, thread: state.id, wait: "0", password }),
      });
      const data = await response.json().catch(() => ({})) as {
        ok?: boolean;
        id?: string;
        waiting?: boolean;
        error?: string;
        sessionView?: BrowserSessionViewState;
      };
      if (response.ok && data.ok && data.id) {
        const nextSv: BrowserSessionViewState = data.sessionView ?? {
          views: ["chat", "terminal"],
          driver: "terminal",
          open: true,
          terminalId: data.id,
          terminalUnavailableReason: null,
          pendingPrompt: sessionView?.pendingPrompt ?? null,
        };
        setState(prev => ({ ...prev, sessionView: nextSv }));
        setMountedTerminalId(data.id);
        setWaitingToOpenTerminal(false);
        setPasswordDialog(null);
        saveChatScroll();
        setActiveView("terminal");
        return { ok: true };
      }
      if (data.waiting) {
        setWaitingToOpenTerminal(true);
        setPasswordDialog(null);
        return { ok: false, waiting: true, ...(data.error ? { error: data.error } : {}) };
      }
      const err = data.error ?? "Couldn't open the terminal. Try again.";
      if (response.status === 403 && /password/i.test(err)) {
        return { ok: false, needPassword: true, error: err };
      }
      setTerminalError(err);
      return { ok: false, error: err };
    } catch {
      if (controller.signal.aborted) return { ok: false };
      const err = "The console didn't answer. Try again.";
      setTerminalError(err);
      return { ok: false, error: err };
    } finally {
      if (startAbortRef.current === controller) startAbortRef.current = null;
      setStartingTerminal(false);
    }
  }, [csrf, state.id, sessionView?.pendingPrompt, saveChatScroll]);

  const requestSwitchToTerminal = useCallback(async (trigger?: HTMLElement | null) => {
    setTerminalError(null);
    if (sessionView !== null && !sessionView.views.includes("terminal")) return;
    if (sessionView?.open && sessionView.terminalId) {
      setMountedTerminalId(sessionView.terminalId);
      saveChatScroll();
      setActiveView("terminal");
      return;
    }
    if (state.running || sessionView?.switchingToTerminal) {
      setWaitingToOpenTerminal(true);
      return;
    }
    const anchor = trigger ?? segWrapRef.current?.querySelectorAll<HTMLElement>("button")[1] ?? segWrapRef.current;
    if (!passwordless && localStepUp === undefined) {
      if (anchor) setPasswordDialog({ trigger: anchor, error: null });
      return;
    }
    const result = await postStartTerminal("");
    if (result.needPassword && anchor) {
      setPasswordDialog({ trigger: anchor, error: null });
    }
  }, [sessionView, state.running, passwordless, localStepUp, postStartTerminal, saveChatScroll]);

  const cancelSwitchToTerminal = useCallback(() => {
    startAbortRef.current?.abort();
    setWaitingToOpenTerminal(false);
    setTerminalError(null);
    if (sessionView?.switchingToTerminal && HEX32_RE.test(state.id)) {
      void fetch("/term/cancel-switch", {
        method: "POST",
        headers: keyed({ accept: "application/json" }),
        credentials: "same-origin",
        body: new URLSearchParams({ csrf, thread: state.id }),
      }).then(() => { void refreshDetail(); }).catch(() => {});
    }
  }, [sessionView?.switchingToTerminal, state.id, csrf, refreshDetail]);

  useEffect(() => {
    if (!waitingToOpenTerminal || state.running || startingTerminal) return;
    if (sessionView?.open && sessionView.terminalId) {
      setWaitingToOpenTerminal(false);
      setMountedTerminalId(sessionView.terminalId);
      saveChatScroll();
      setActiveView("terminal");
      return;
    }
    setWaitingToOpenTerminal(false);
    void requestSwitchToTerminal();
  }, [waitingToOpenTerminal, state.running, startingTerminal, sessionView, requestSwitchToTerminal, saveChatScroll]);

  useEffect(() => {
    if (!offersTerminal) return;
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.isComposing || event.altKey || event.shiftKey || !event.metaKey || event.key.toLowerCase() !== "t") return;
      if (document.querySelector("[role=dialog],dialog[open]")) return;
      if (activeView === "terminal") return;
      event.preventDefault();
      void requestSwitchToTerminal();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [offersTerminal, activeView, requestSwitchToTerminal]);

  async function submitTerminalPassword(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (startingTerminal || !passwordDialog) return;
    const value = new FormData(event.currentTarget).get("token");
    const password = typeof value === "string" ? value : "";
    const result = await postStartTerminal(password);
    if (!result.ok && !result.waiting) {
      setPasswordDialog(prev => prev ? { ...prev, error: result.error ?? "Enter your Toolroll password to start a terminal." } : null);
    }
  }

  // Subscribe to the page's existing live SSE stream (direct-chat:<id>).
  useLiveRoom(`direct-chat:${state.id}`, event => {
    if (event === "change" || event === "turn" || event === "reload") {
      void refreshDetail();
    } else if (event === "lost") {
      setConnectionNotice("Connection lost. Reconnecting…");
      void refreshDetail();
    }
  });

  // Gentle fallback poll while a turn runs, a terminal drives, or a switch/follow-up waits.
  const fastSessionPoll = terminalOpen || waitingToOpenTerminal || sessionView?.switchingToTerminal === true || (state.queuedFollowUp != null && !state.queuedFollowUp.held);
  useEffect(() => {
    if (!HEX32_RE.test(state.id) || (!state.running && !fastSessionPoll)) return;
    const timer = window.setInterval(() => {
      if (!document.hidden) void refreshDetail();
    }, fastSessionPoll ? 450 : 1200);
    return () => window.clearInterval(timer);
  }, [state.id, state.running, fastSessionPoll, refreshDetail]);

  const stopTurn = useCallback(async () => {
    if (stopping) return;
    setStopping(true);
    setSwitchError(null);
    try {
      const response = await fetch(`/engine/direct-chats/${encodeURIComponent(state.id)}/stop`, {
        method: "POST",
        credentials: "same-origin",
        headers: keyed({ "content-type": "application/x-www-form-urlencoded", accept: "application/json" }),
        body: new URLSearchParams({ csrf }).toString(),
      });
      const data = await response.json().catch(() => null) as { ok?: boolean; error?: string } | null;
      if (!response.ok || !data?.ok) throw new Error(data?.error ?? "");
      if (terminalOpen) setStopping(false);
      void refreshDetail();
    } catch {
      setSwitchError("Couldn’t stop this turn. Refresh and try again.");
      setStopping(false);
    }
  }, [stopping, state.id, csrf, terminalOpen, refreshDetail]);

  useTurnEscape(state.running && !stopping && activeView === "chat", () => { void stopTurn(); });

  async function applyHarnessSwitch(next: { provider: string; modelId: string; effort: string }) {
    setSelectedProvider(next.provider);
    setSelectedModel(next.modelId);
    setSelectedEffort(next.effort);
    if (agents.find(a => a.id === next.provider)?.ready === false) {
      setSwitchError(null);
      setSwitchStatus(null);
      return;
    }
    setSwitching(true);
    setSwitchError(null);
    setSwitchStatus(null);
    try {
      const body = new URLSearchParams({
        csrf,
        provider: next.provider,
        model: next.modelId,
        effort: next.effort,
      });
      const res = await fetch(`/engine/direct-chats/${encodeURIComponent(state.id)}/model`, {
        method: "POST",
        credentials: "same-origin",
        headers: keyed({ "content-type": "application/x-www-form-urlencoded", accept: "application/json" }),
        body: body.toString(),
      });
      const data = await res.json().catch(() => ({})) as {
        ok?: boolean;
        said?: string;
        error?: string;
        queued?: boolean;
        queuedSwitch?: { provider: string; pickerProvider?: string; providerLabel?: string; modelId: string; effort: string | null; held?: string | null } | null;
      };
      if (!res.ok || !data.ok) {
        setSwitchError(data.error ?? "Couldn’t switch models. Try again.");
        return;
      }
      if (data.queued && data.queuedSwitch) {
        setQueuedSwitch({
          provider: data.queuedSwitch.provider,
          ...(data.queuedSwitch.pickerProvider ? { pickerProvider: data.queuedSwitch.pickerProvider } : {}),
          providerLabel: data.queuedSwitch.providerLabel ?? agentLabel(agents, data.queuedSwitch.provider),
          modelId: data.queuedSwitch.modelId,
          effort: data.queuedSwitch.effort,
          ...(data.queuedSwitch.held ? { held: data.queuedSwitch.held } : {}),
        });
      } else {
        setQueuedSwitch(null);
        setSwitchStatus(data.said ?? "Model updated.");
        setState(prev => ({
          ...prev,
          provider: next.provider,
          pickerProvider: next.provider,
          providerLabel: agentLabel(agents, next.provider),
          modelId: next.modelId,
          effort: next.effort,
        }));
      }
    } catch {
      setSwitchError("Could not reach the Toolroll console.");
    } finally {
      setSwitching(false);
    }
  }

  // ---- File / picture attachment upload ----
  const attachFile = useCallback((file: File, preview = true) => {
    setAttachError(null);
    const problem = validateDirectChatFile(file);
    if (problem !== null) {
      setAttachError(problem);
      return;
    }
    const tempId = `up-${++uploadSeqRef.current}`;
    let previewUrl: string | undefined;
    if (preview && isImageAttachment(file.type, file.name) && typeof URL.createObjectURL === "function") {
      try {
        previewUrl = URL.createObjectURL(file);
        previewUrlsRef.current.add(previewUrl);
      } catch { /* fallback to artifact URL after upload */ }
    }
    setPendingUploads(prev => [...prev, {
      tempId,
      filename: file.name || "attachment",
      mimeType: file.type,
      byteSize: file.size,
      ...(previewUrl ? { previewUrl } : {}),
    }]);
    void uploadDirectChatAttachment(state.id, file, csrf).then(result => {
      setPendingUploads(prev => prev.filter(one => one.tempId !== tempId));
      if (cancelledUploadsRef.current.delete(tempId)) {
        if (previewUrl) {
          try { URL.revokeObjectURL(previewUrl); } catch { /* ignore */ }
          previewUrlsRef.current.delete(previewUrl);
        }
        return;
      }
      if (!result.ok) {
        if (previewUrl) {
          try { URL.revokeObjectURL(previewUrl); } catch { /* ignore */ }
          previewUrlsRef.current.delete(previewUrl);
        }
        setAttachError(result.error);
        return;
      }
      const nextAttachment: UploadedDirectAttachment = {
        ...result.attachment,
        ...(previewUrl ? { previewUrl } : {}),
      };
      setUploadedFiles(prev => [...prev, nextAttachment]);
      setState(prev => ({
        ...prev,
        attachments: [
          ...(prev.attachments ?? []),
          {
            id: result.attachment.id,
            kind: "attachment",
            filename: result.attachment.filename,
            mimeType: result.attachment.mimeType,
            byteSize: result.attachment.byteSize,
            url: result.attachment.url,
            sourcePath: result.attachment.cloneRelativePath,
            createdAt: new Date().toISOString(),
          },
        ],
      }));
    });
  }, [state.id, csrf]);

  const removeAttachment = useCallback((id: string) => {
    setAttachError(null);
    if (id.startsWith("up-")) {
      cancelledUploadsRef.current.add(id);
      setPendingUploads(prev => {
        const hit = prev.find(one => one.tempId === id);
        if (hit?.previewUrl) {
          try { URL.revokeObjectURL(hit.previewUrl); } catch { /* ignore */ }
          previewUrlsRef.current.delete(hit.previewUrl);
        }
        return prev.filter(one => one.tempId !== id);
      });
      return;
    }
    setUploadedFiles(prev => {
      const hit = prev.find(one => one.id === id);
      if (hit?.previewUrl) {
        try { URL.revokeObjectURL(hit.previewUrl); } catch { /* ignore */ }
        previewUrlsRef.current.delete(hit.previewUrl);
      }
      return prev.filter(one => one.id !== id);
    });
  }, []);

  const hasFilesTransfer = (transfer: DataTransfer | null): boolean => {
    if (transfer === null) return false;
    if (transfer.files && transfer.files.length > 0) return true;
    return Array.from(transfer.types ?? []).includes("Files");
  };

  const onDragEnter = (event: DragEvent<HTMLDivElement>) => {
    if (!hasFilesTransfer(event.dataTransfer)) return;
    event.preventDefault();
    dragDepthRef.current += 1;
    setDragging(true);
  };
  const onDragOver = (event: DragEvent<HTMLDivElement>) => {
    if (!hasFilesTransfer(event.dataTransfer)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "copy";
    if (!dragging) setDragging(true);
  };
  const onDragLeave = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) setDragging(false);
  };
  const onDrop = (event: DragEvent<HTMLDivElement>) => {
    const dropped = Array.from(event.dataTransfer?.files ?? []);
    dragDepthRef.current = 0;
    setDragging(false);
    if (dropped.length === 0) return;
    event.preventDefault();
    for (const file of dropped) attachFile(file);
  };

  const onPaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    const data = event.clipboardData;
    if (!data) return;
    const pastedImages: File[] = [];
    for (const item of Array.from(data.items ?? [])) {
      if (item.kind === "file" && item.type.startsWith("image/")) {
        const img = item.getAsFile();
        if (img !== null) pastedImages.push(img);
      }
    }
    if (pastedImages.length === 0) {
      for (const file of Array.from(data.files ?? [])) {
        if (file.type.startsWith("image/")) pastedImages.push(file);
      }
    }
    if (pastedImages.length > 0) {
      const plain = data.getData("text/plain");
      if (plain === "") event.preventDefault();
      for (const img of pastedImages) attachFile(img);
    }
  };

  // ---- Diff jump when clicking a changed file link in an answer or the Changes panel ----
  const jumpToDiffOffset = useCallback((_path: string, offset: number) => {
    setChangesOpen(true);
    requestAnimationFrame(() => {
      const pre = diffRef.current ?? document.querySelector<HTMLPreElement>("pre[data-direct-chat-diff]");
      if (!pre) return;
      const details = pre.closest("details");
      if (details) details.open = true;
      pre.focus({ preventScroll: true });
      if (pre.firstChild && pre.firstChild.nodeType === Node.TEXT_NODE && offset < (pre.firstChild.textContent?.length ?? 0)) {
        try {
          const range = document.createRange();
          range.setStart(pre.firstChild, offset);
          range.setEnd(pre.firstChild, offset + 1);
          pre.scrollTop += range.getBoundingClientRect().top - pre.getBoundingClientRect().top;
        } catch { /* keep focused at top */ }
      }
    });
  }, []);

  // ---- Submit handler (native POST when idle; live follow-up queue POST while running) ----
  const hasReadyAttachments = uploadedFiles.length > 0;
  const combinedPrompt = hasReadyAttachments ? composeDirectChatPrompt(draft.text, uploadedFiles) : draft.text;
  const isEmpty = draft.text.trim() === "" && !hasReadyAttachments;
  const sendBlocked = selectedUnready || switching || switchError !== null || pendingUploads.length > 0 || queuing;
  const showStopOnly = state.running && isEmpty && pendingUploads.length === 0;

  // Comments use the same message endpoint, keeping any independent composer draft and uploads intact.
  const commentTarget = useRef<string | null>(null);
  commentTarget.current = sendBlocked || state.isLegacy || state.id !== view.id ? null : state.id;
  async function queueFollowUp(promptToSend: string, commentRequest?: string, yes?: { request: string; sendAnyway: string }): Promise<string | null> {
    if (commentRequest) {
      try {
        const res = await fetch(`/engine/direct-chats/${encodeURIComponent(state.id)}?inline=1`, { cache: "no-store", credentials: "same-origin" });
        const latest = res.ok ? await res.json() as EngineDetailPayload & { thread: { id: string } } : null;
        if (latest?.thread?.id !== state.id || !latest.diff || latest.diff.unread || typeof latest.diff.diffText !== "string")
          return "Couldn’t check the latest changes. Try again.";
        if (commentTarget.current !== state.id || !formRef.current?.isConnected)
          return "Check the chat before sending comments.";
        const next = mergeEngineDetail(state, latest);
        if (next.diff.diffText !== state.diff.diffText || JSON.stringify(next.diff.changedFiles) !== JSON.stringify(state.diff.changedFiles)
            || next.provider !== state.provider || next.modelId !== state.modelId) {
          setState(prev => mergeEngineDetail(prev, latest));
          return "The chat changed. Review your comments before sending.";
        }
      } catch { return "Couldn’t check the latest changes. Try again."; }
    }
    setQueuing(true);
    if (!commentRequest) setSendError(null);
    try {
      const again = unanswered.current?.prompt === promptToSend ? unanswered.current.request : null;
      const request = commentRequest ?? yes?.request ?? again ?? makeHex32RequestId();
      const anyway = yes ?? (commentYes.current?.request === request ? commentYes.current : null);
      const body = new URLSearchParams({
        csrf,
        request,
        prompt: promptToSend,
        queueIfRunning: "1",
        askSecrets: "1",
        ...(anyway ? { sendAnyway: anyway.sendAnyway } : {}),
      });
      if (!commentRequest) {
        sending.current = request;
        unanswered.current = { prompt: promptToSend, request };
        try { keepText(draftKey, { ...draft, submitted: request, submittedPrompt: promptToSend }); } catch { /* This page still knows it. */ }
      }
      const res = await fetch(`/engine/direct-chats/${encodeURIComponent(state.id)}/messages`, {
        method: "POST",
        credentials: "same-origin",
        headers: keyed({ "content-type": "application/x-www-form-urlencoded", accept: "application/json" }),
        body: body.toString(),
      });
      const data = await res.json().catch(() => null) as {
        ok?: boolean;
        error?: string;
        queued?: boolean;
        queuedFollowUp?: { requestId?: string; prompt: string; queuedAt: string; held?: string | null; removeAction?: string | null };
        pastedSecret?: Omit<Pasted, "words">;
      } | null;
      if (data && !commentRequest) {
        unanswered.current = null;
        if (!data.ok) try { keepText(draftKey, draft); } catch { /* Keep the in-memory draft. */ }
      }
      if (data?.pastedSecret && commentRequest) {
        commentYes.current = { request, sendAnyway: data.pastedSecret.sendAnyway };
        return "A comment looks like it holds a key. Take it out, or send again to send it anyway.";
      }
      if (data?.pastedSecret) {
        setPasted({ found: { ...data.pastedSecret, words: data.error ?? "" }, sent: promptToSend, request });
        return null;
      }
      if (!res.ok || !data?.ok) {
        if (!data) void refreshDetail();
        return data?.error ?? "Couldn’t send that follow-up. Try again.";
      }
      if (commentRequest && prevThreadIdRef.current !== state.id) return null;
      if (!commentRequest) {
        saveDraft({ text: "" });
        setUploadedFiles([]);
      }
      if (data.queued && data.queuedFollowUp) {
        setState(prev => ({ ...prev, queuedFollowUp: data.queuedFollowUp! }));
      }
      void refreshDetail();
      return null;
    } catch {
      // It may have arrived.
      void refreshDetail();
      return "Delivery isn’t confirmed. Try again. It won’t arrive twice.";
    } finally {
      sending.current = null;
      setQueuing(false);
    }
  }

  /** Opens the person's own card. `value` goes nowhere but its field. The composer keeps all of `from` until the card is
   * on screen, and then only `rest`. Asked again before that, it looks for the same card. */
  async function openSecret(name: string | null, value: string, from: string, rest: string) {
    setSendError(null);
    if (opened?.leaves?.from === from) { await refreshDetail(); return; }
    setQueuing(true);
    const sent = await postChat("/" + state.id + "/messages", { csrf, request: makeHex32RequestId(), prompt: name ? "/secret " + name : "/secret" });
    setQueuing(false);
    if (!sent.ok) return setSendError(sent.error);
    if (!sent.turnId) return;
    cardLate.current = true;
    setOpened({ turn: sent.turnId, value, leaves: { from, rest, name } });
    await refreshDetail();
  }
  useEffect(() => {
    const leaves = opened?.leaves;
    if (!leaves || !state.turns.some(turn => turn.id === opened.turn && turn.secretCard)) return;
    cardLate.current = false;
    setOpened({ turn: opened.turn, value: opened.value });
    // Words changed meanwhile are the person's own.
    if (draft.text !== leaves.from) return;
    if (leaves.rest && leaves.name) placed.current.push(leaves.name);
    setSendError(null);
    saveDraft({ text: leaves.rest });
  }, [opened, state.turns, draft.text, saveDraft]);

  // "Use last message" can bring back one saved with CR LF.
  const written = plainLines(draft.text), place = pasted && inDraft(written, pasted.sent, pasted.found);
  function savePasted() {
    if (!place) return;
    const { name, value, rest } = cutSecret(written, place, placed.current);
    if (name) return void openSecret(name, value, draft.text, rest);
    saveDraft({ text: rest });
    textareaRef.current?.focus();
  }

  function onComposerSubmit(event: FormEvent<HTMLFormElement>) {
    setSendError(null);
    const formPrompt = new FormData(event.currentTarget).get("prompt");
    const livePrompt = hasReadyAttachments
      ? combinedPrompt
      : (typeof formPrompt === "string" ? formPrompt : draft.text);
    const submitEmpty = livePrompt.trim() === "" && !hasReadyAttachments;
    if (sendBlocked || submitEmpty) {
      event.preventDefault();
      return;
    }
    const secret = secretCommand(hasReadyAttachments ? draft.text : livePrompt);
    if (secret) {
      event.preventDefault();
      // Whatever followed the name may be the value. It goes before anything is sent.
      const asked = secret.name ? "/secret " + secret.name : "/secret";
      saveDraft({ text: asked });
      if (secret.long) setSendError(NAME_WORDS);
      else void openSecret(secret.name, "", asked, "");
      return;
    }
    if (state.running || terminalOpen || mayHoldSecret(livePrompt) || unanswered.current?.prompt === livePrompt) {
      event.preventDefault();
      void queueFollowUp(livePrompt).then(setSendError);
      return;
    }
    try {
      const saved = keptText(draftKey) as TextDraft | null;
      if (saved && typeof saved.text === "string" && (saved.text === formPrompt || saved.text === draft.text)) {
        const submitted = { ...saved, submitted: state.requestId, ...(typeof formPrompt === "string" && formPrompt !== saved.text ? { submittedPrompt: formPrompt } : {}) };
        keepText(draftKey, submitted);
      }
    } catch { /* A failed submission still leaves the original draft. */ }
  }

  function onComposerKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (slashMenuOpen && !event.nativeEvent.isComposing) {
      if (event.key === "ArrowDown") {
        event.preventDefault();
        setSlashIndex(i => (i + 1) % slashMatches.length);
        return;
      }
      if (event.key === "ArrowUp") {
        event.preventDefault();
        setSlashIndex(i => (i - 1 + slashMatches.length) % slashMatches.length);
        return;
      }
      if (event.key === "Tab" || (event.key === "Enter" && !event.shiftKey)) {
        event.preventDefault();
        pickSlashCommand(slashMatches[slashSafeIndex]!);
        return;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        setSlashDismissed(true);
        return;
      }
    }
    undoKey(event, draft, saveDraft);
    if (event.defaultPrevented) return;
    if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing && (returnSends() || event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      if (!sendBlocked && !isEmpty) formRef.current?.requestSubmit();
    }
  }

  async function removeQueuedFollowUp(action: string) {
    if (removingQueue) return;
    setRemovingQueue(true);
    try {
      const res = await fetch(action, {
        method: "POST",
        credentials: "same-origin",
        headers: keyed({ "content-type": "application/x-www-form-urlencoded", accept: "application/json" }),
        body: new URLSearchParams({ csrf, ...(state.queuedFollowUp?.requestId ? { request: state.queuedFollowUp.requestId } : {}) }).toString(),
      });
      if (res.ok) {
        setState(prev => ({ ...prev, queuedFollowUp: null }));
        void refreshDetail();
      }
    } catch { /* ignore */ } finally {
      setRemovingQueue(false);
    }
  }

  const lastTurn = state.turns.at(-1);
  const canRestoreLast = Boolean(
    !state.running
    && lastTurn?.errorText
    && !draft.text
    && !state.queuedFollowUp
    && lastTurn.userPrompt
    && lastTurn.userPrompt.length <= 20000,
  );
  const totalTokens = state.usage
    ? state.usage.inputTokens + state.usage.outputTokens + state.usage.cacheReadTokens + state.usage.cacheCreationTokens
    : 0;
  const activeModelLabel = models.find(m => m.provider === (state.pickerProvider ?? state.provider) && m.id === state.modelId)?.label ?? state.modelId;
  const queued = state.queuedFollowUp ?? null;
  const queuedHeld = queued !== null && queued.held !== null && queued.held !== undefined && queued.held !== "";
  const contextMeter = formatDirectChatContextMeter(state.usage);
  const rails = state.guardrails?.state === "off" ? null : state.guardrails;
  const waiting = !!rails?.pending.length;
  const turbo = useTurboControl(state.id, rails, () => void refreshDetail());
  const [Card, setCard] = useState<typeof import("./turbo-card.js").TurboCard | null>(null);
  const [cardFailed, setCardFailed] = useState(false);
  const preload = !!rails;
  useEffect(() => {
    if (!preload) return;
    void import("./turbo-card.js").then(module => setCard(() => module.TurboCard)).catch(() => setCardFailed(true));
  }, [preload]);
  const Meta = rails ? "div" : "p";

  return (
    <div className={cn("lc dc", changesOpen && "dc--panel-open")} data-direct-chat-page="" data-direct-chat-id={state.id}>
      <div className="dc-main">
        <header className="dc-header">
          <div className="dc-header-left">
            <a className="k-btn k-btn-ghost k-btn-sm dc-back-link" href="/direct-chats" aria-label="All Direct Chats">
              <KIcon name="back" small />
              <span className="dc-back-text">Chats</span>
            </a>
            <div className="dc-header-title">
              <h1 className="k-same">{state.title || "Direct Chat"}</h1>
              <Meta className="dc-header-meta">
                <span>{state.project}</span>
                <span aria-hidden="true">·</span>
                <span>{state.providerLabel}</span>
                {activeModelLabel && (
                  <>
                    <span aria-hidden="true">·</span>
                    <span className="dc-header-model">{activeModelLabel}</span>
                  </>
                )}
                {rails && <>
                  <span aria-hidden="true">·</span>
                  <TurboHeader key={state.id} thread={state.id} rails={rails} button={turbo.button} />
                </>}
              </Meta>
            </div>
          </div>

          <div className="dc-header-actions">
            {showSwitchControl && (
              <div className="dc-view-switch" ref={segWrapRef} data-direct-chat-view-switch="">
                <KSeg
                  label="View"
                  current={activeView}
                  items={[
                    { key: "chat", label: "Chat" },
                    { key: "terminal", label: "Terminal", disabled: terminalDisabled, title: terminalHelp },
                  ]}
                  onChange={key => {
                    if (key === "terminal") void requestSwitchToTerminal();
                    else switchToChat();
                  }}
                />
              </div>
            )}
            {contextMeter && (
              <span
                data-direct-chat-context-meter=""
                className="dc-context-meter tabular-nums"
                data-high={contextMeter.percent >= 80 ? "1" : undefined}
                title={`Context window: ${contextMeter.contextTokens.toLocaleString("en-US")} of ${contextMeter.contextWindow.toLocaleString("en-US")} tokens (${contextMeter.percent}%)`}
              >
                {contextMeter.label}
              </span>
            )}
            {state.usage && (
              <HeaderPopover label="Token usage" summary={<span className="tabular-nums">{formatTokenCount(totalTokens)} tokens</span>}>
                <p className="dc-usage-title">Token usage</p>
                <dl className="tabular-nums dc-usage-dl">
                  {contextMeter ? (
                    <div><dt>Context</dt><dd>{contextMeter.percent}% ({contextMeter.contextTokens.toLocaleString("en-US")} / {contextMeter.contextWindow.toLocaleString("en-US")})</dd></div>
                  ) : state.usage.contextTokens > 0 ? (
                    <div><dt>Context</dt><dd>{state.usage.contextTokens.toLocaleString("en-US")}</dd></div>
                  ) : null}
                  <div><dt>Input</dt><dd>{state.usage.inputTokens.toLocaleString("en-US")}</dd></div>
                  <div><dt>Cached</dt><dd>{state.usage.cacheReadTokens.toLocaleString("en-US")}</dd></div>
                  {state.usage.cacheCreationTokens > 0 && (
                    <div><dt>Cache writes</dt><dd>{state.usage.cacheCreationTokens.toLocaleString("en-US")}</dd></div>
                  )}
                  <div><dt>Output</dt><dd>{state.usage.outputTokens.toLocaleString("en-US")}</dd></div>
                  {state.usage.costUsd !== null && (
                    <div><dt>Estimated cost</dt><dd>${state.usage.costUsd.toFixed(4)}</dd></div>
                  )}
                </dl>
              </HeaderPopover>
            )}
            <KButton
              variant={changesOpen ? "tinted" : "ghost"}
              sm
              className="dc-changes-btn"
              data-direct-chat-changes-toggle=""
              aria-expanded={changesOpen}
              label={state.diff.changedFiles.length > 0 ? `Changes · ${state.diff.changedFiles.length}` : "Changes"}
              onClick={() => setChangesOpen(prev => !prev)}
            />
            {!state.running && state.diff.changedFiles.length > 0 && (
              <PostForm action={`/direct-chats/${encodeURIComponent(state.id)}/ship-review`} className="lc-tb-form">
                <KButton variant="tinted" sm type="submit" label="Ship" />
              </PostForm>
            )}
            {turbo.more}
          </div>
        </header>
        {turbo.problem && <KNotice>{turbo.problem}</KNotice>}

        {passwordDialog !== null && (
          <DirectChatTerminalPasswordPopover
            trigger={passwordDialog.trigger}
            error={passwordDialog.error}
            busy={startingTerminal}
            onClose={() => setPasswordDialog(null)}
            onSubmit={event => void submitTerminalPassword(event)}
          />
        )}

        {mountedTerminalId !== null && (
          TerminalPane !== null ? (
            <TerminalPane
              terminalId={mountedTerminalId}
              csrf={csrf}
              visible={activeView === "terminal"}
              onReturnToChat={switchToChat}
              onEnded={() => {
                setMountedTerminalId(null);
                setState(prev => ({
                  ...prev,
                  queuedFollowUp: prev.sessionView?.open ? null : prev.queuedFollowUp ?? null,
                  sessionView: prev.sessionView
                    ? { ...prev.sessionView, driver: "chat", open: false, terminalId: null, pendingPrompt: null }
                    : prev.sessionView ?? null,
                }));
                setActiveView("chat");
                void refreshDetail();
              }}
            />
          ) : activeView === "terminal" ? (
            <div className="dc-term-loading">
              <p className="k-note" data-direct-chat-terminal-loading="">Opening terminal…</p>
            </div>
          ) : null
        )}

        <div className="dc-chat-pane" hidden={activeView === "terminal"} data-direct-chat-chat-pane="">
        <DirectChatScroll className="lc-scroll dc-scroll" contentClassName="lc-thread dc-thread" resetKey={state.id}>
          {state.turns.length === 0 && queued === null ? (
            <div className="lc-empty dc-empty" data-direct-chat-empty="">
              <AgentFace provider={state.pickerProvider ?? state.provider} size="lg" />
              <h2>Chat with {state.providerLabel}</h2>
              <p>{state.project}{activeModelLabel ? ` · ${activeModelLabel}` : ""}</p>
            </div>
          ) : (
            <div className="lc-messages dc-messages">
              {state.turns.map((turn, index) => {
                const isRunningTurn = turn.status === "running" || (turn.status === undefined && state.running && index === state.turns.length - 1);
                const isStoppedTurn = turn.status === "stopped" || (turn.status === "interrupted" && !turn.errorText);
                const turnProvider = turn.provider ?? state.pickerProvider ?? state.provider;
                const turnProviderLabel = turn.providerLabel ?? state.providerLabel;
                const friendlyErr = turn.errorText ? (capacityProblem(turnProviderLabel, turn.errorText) ?? turn.errorText) : turn.failedPatch ? "The agent stopped before it could finish." : null;
                const hasAgentContent = isRunningTurn
                  || turn.assistantText.trim() !== ""
                  || (turn.tools?.length ?? 0) > 0
                  || (turn.searches?.length ?? 0) > 0
                  || (turn.timeline?.length ?? 0) > 0
                  || (turn.artifacts?.length ?? 0) > 0
                  || isStoppedTurn
                  || friendlyErr !== null;

                return (
                  <div key={turn.id} className="dc-turn" data-turn={turn.id}>
                    {turn.switchedFromProvider !== null && turn.switchedFromProvider !== undefined && (
                      <p className="lc-divider" role="separator" data-direct-chat-switch-divider="">
                        <span>Switched from {turn.switchedFromLabel ?? agentLabel(agents, turn.switchedFromProvider)} → {turnProviderLabel}</span>
                      </p>
                    )}

                    {turn.userPrompt && <UserMessageBubble prompt={turn.userPrompt} attachments={state.attachments ?? []} />}

                    {hasAgentContent && (
                      <Message from="assistant" className="lc-msg lc-lead dc-agent-msg" aria-label={turnProviderLabel}>
                        <header className="lc-who">
                          <AgentFace provider={turnProvider} />
                          <b>{turnProviderLabel}</b>
                        </header>

                        <TurnWork
                          turn={turn}
                          running={isRunningTurn}
                          waiting={waiting && isRunningTurn}
                          hydrated={hydrated}
                          paths={paths}
                          onOpenFile={jumpToDiffOffset}
                        />

                        {(turn.artifacts?.length ?? 0) > 0 && <TurnArtifacts artifacts={turn.artifacts!} />}

                        {isStoppedTurn && <p className="lc-stopped" data-stopped-answer="">{STOPPED_ANSWER}</p>}

                        {friendlyErr !== null && <KNotice>{friendlyErr}</KNotice>}
                        {turn.failedPatch && (
                          <details className="dc-diff-fold" data-failed-patch="">
                            <summary>Changes before the error</summary>
                            <pre className="k-mono dc-diff-pre" tabIndex={0} aria-label="Changes before the error">{turn.failedPatch}</pre>
                          </details>
                        )}
                      </Message>
                    )}
                    {turn.secretCard && (() => {
                      // A live update can bring the card before the reply that says it is ours. The key starts it again then.
                      const mine = opened?.turn === turn.id ? opened : null, key = turn.secretCard.id + (mine ? "-mine" : "");
                      return turn.secretCard.askName && !turn.secretCard.result
                        ? <SecretName key={key} card={turn.secretCard} thread={state.id} turn={turn.id} csrf={csrf} focus={mine !== null} refresh={() => void refreshDetail()} leave={() => textareaRef.current?.focus()} />
                        : <SecretCard inline key={key} card={turn.secretCard} thread={state.id} turn={turn.id} typed={mine?.value}
                          refresh={() => { setOpened(one => one && { ...one, value: "" }); void refreshDetail(); }} />;
                    })()}
                    {!turn.secretCard && !state.isLegacy && !state.running && !isRunningTurn && (
                      <TurnHistoryActions threadId={state.id} turnId={turn.id} csrf={csrf} last={turn.id === state.turns.at(-1)?.id} />
                    )}
                  </div>
                );
              })}

              {queued !== null && (
                <UserMessageBubble
                  prompt={queued.prompt}
                  attachments={state.attachments ?? []}
                  waiting
                  dataAttrs={{ "data-direct-chat-queued-followup": "", "data-held": queuedHeld ? "" : undefined }}
                  delivery={(
                    <div className="lc-delivery">
                      <span className="lc-delivery-words">{queuedHeld ? queued.held : "Will be read next"}</span>
                      {queued.removeAction && !queuedHeld && (
                        <PostForm
                          action={queued.removeAction}
                          className="inline"
                          onSubmit={event => {
                            event.preventDefault();
                            void removeQueuedFollowUp(queued.removeAction!);
                          }}
                        >
                          <button type="submit" className="lc-delivery-act" disabled={removingQueue} data-direct-chat-remove-followup="">
                            {removingQueue ? "Removing…" : "Remove"}
                          </button>
                        </PostForm>
                      )}
                    </div>
                  )}
                />
              )}
            </div>
          )}
          <AttachedPages key={state.id} kind="thread" id={state.id} running={state.running} readOnly={!!state.isLegacy}
            competing={changesOpen || activeView !== "chat"} onOpen={() => setChangesOpen(false)}
            attach={file => attachFile(file, false)} edit={text => saveDraft(recordEdit(draft, text))} />
        </DirectChatScroll>

        {state.isLegacy ? (
          <div className="so-composer-area lc-dock lc-past">
            <p className="k-note" data-direct-chat-read-only="">Imported from an earlier version: read only. Start a new Direct Chat to go on.</p>
            <a className="k-link" href="/direct-chats">All Direct Chats</a>
          </div>
        ) : (
          <div className="so-composer-area lc-dock dc-composer-area" data-direct-chat-composer="">
            {connectionNotice !== null && (
              <p className="k-note dc-status-line" role="status">{connectionNotice}</p>
            )}
            {queuedSwitch !== null && (
              queuedSwitch.held ? (
                <div className="dc-status-line" data-direct-chat-queued-switch-held="">
                  <KNotice>Switch to {queuedSwitch.providerLabel} held: {queuedSwitch.held}</KNotice>
                </div>
              ) : (
                <p className="k-note dc-status-line" data-direct-chat-queued-switch="">
                  Switching to {queuedSwitch.providerLabel} after this turn…
                </p>
              )
            )}
            {switchStatus !== null && queuedSwitch === null && (
              <p className="k-note dc-status-line" role="status">{switchStatus}</p>
            )}
            {switchError !== null && (
              <div className="dc-status-line"><KNotice>{switchError}</KNotice></div>
            )}
            {terminalError !== null && (
              <div className="dc-status-line"><KNotice>{terminalError}</KNotice></div>
            )}
            {showWaitingSwitch && (
              <div className="dc-switch-row" data-direct-chat-switching-terminal="">
                <span className="dc-switch-row-text">Waiting for the current reply to finish</span>
                <KButton variant="ghost" sm label="Cancel" onClick={cancelSwitchToTerminal} />
              </div>
            )}
            {pendingPrompt !== null && (
              <div className="dc-prompt-row" data-direct-chat-pending-prompt={pendingPrompt.kind}>
                <span className="dc-prompt-row-text">
                  <RowStatusGlyph tone="" state="needs" small />
                  <span>{pendingPromptHeadline(pendingPrompt.kind, state.providerLabel)}</span>
                </span>
                <KButton
                  variant="tinted"
                  sm
                  label="Answer in terminal"
                  onClick={event => void requestSwitchToTerminal(event.currentTarget)}
                />
              </div>
            )}

            {slashMenuOpen && (
              <div
                ref={slashMenuRef}
                id="direct-chat-slash-menu"
                role="listbox"
                aria-label="Slash commands"
                data-direct-chat-slash-menu=""
                className="dc-slash-menu"
              >
                {slashMatches.map((cmd, idx) => {
                  const selected = idx === slashSafeIndex;
                  return (
                    <button
                      key={cmd.name}
                      type="button"
                      id={"direct-chat-slash-option-" + cmd.name}
                      role="option"
                      tabIndex={-1}
                      aria-selected={selected}
                      data-slash-option={cmd.name}
                      className="dc-slash-option"
                      onMouseDown={e => e.preventDefault()}
                      onMouseEnter={() => setSlashIndex(idx)}
                      onClick={() => pickSlashCommand(cmd)}
                    >
                      <span className="dc-slash-option-text">
                        <span className="k-mono dc-slash-option-name">/{cmd.name}</span>
                        {cmd.argsHint && <span className="k-note dc-slash-option-hint">{cmd.argsHint}</span>}
                        <span className="k-note dc-slash-option-desc">{cmd.description}</span>
                      </span>
                      {(cmd.kind === "skill" || cmd.opensInTerminal) && (
                        <span className="k-note dc-slash-option-kind">{cmd.opensInTerminal ? "terminal" : "skill"}</span>
                      )}
                    </button>
                  );
                })}
              </div>
            )}
            {terminalHint && (
              <p className="k-note dc-status-line" data-direct-chat-terminal-hint="">
                <code>/{terminalHint.name}</code> runs interactively in the CLI.{" "}
                <a className="k-link" href={DIRECT_CHAT_TERMINAL_URL}>Open Terminal</a>
              </p>
            )}
            {rails && Card && <Card key={state.id} thread={state.id} pending={rails.pending} change={changeChat} refresh={() => void refreshDetail()} />}
            {waiting && !Card && (cardFailed
              ? <KNotice>Couldn’t load the request. <a href={`/direct-chats/${state.id}`}>Reload chat</a></KNotice>
              : <p role="status">Loading request…</p>)}
            {pasted && <PastedSecret found={pasted.found} busy={queuing} save={place ? savePasted : null}
              send={() => void queueFollowUp(pasted.sent, undefined, { request: pasted.request, sendAnyway: pasted.found.sendAnyway }).then(setSendError)}
              back={() => { setPasted(null); textareaRef.current?.focus(); }} />}
            <div className="k-composer-field">
              <div
                className={cn(
                  "k-composer dc-composer",
                  !isEmpty && "has-text",
                  state.running && "working",
                  showStopOnly && "dc-composer--stop-only",
                  dragging && "is-dragging",
                )}
                data-k-composer="direct-chat"
                data-has-files={hasReadyAttachments ? "1" : undefined}
                data-send-disabled={sendBlocked ? "1" : undefined}
                data-dragging={dragging ? "1" : undefined}
                onDragEnter={onDragEnter}
                onDragOver={onDragOver}
                onDragLeave={onDragLeave}
                onDrop={onDrop}
              >
                {(uploadedFiles.length > 0 || pendingUploads.length > 0) && (
                  <div className="k-composer-files dc-composer-files" data-direct-chat-attachment-previews="">
                    {uploadedFiles.map(item => {
                      const img = isImageAttachment(item.mimeType, item.filename);
                      const src = item.previewUrl ?? item.url;
                      return (
                        <span key={item.id} className={cn("k-composer-file", img && "dc-composer-file--img")} data-composer-attachment={item.id}>
                          {img && <img src={src} alt={item.filename} className="dc-composer-thumb" />}
                          <span className="k-composer-file-name" title={item.filename}>{item.filename}</span>
                          <span className="k-composer-file-size">{formatAttachmentBytes(item.byteSize)}</span>
                          <button type="button" aria-label={`Remove ${item.filename}`} data-remove-attachment={item.id} onClick={() => removeAttachment(item.id)}>×</button>
                        </span>
                      );
                    })}
                    {pendingUploads.map(item => {
                      const img = isImageAttachment(item.mimeType, item.filename);
                      return (
                        <span key={item.tempId} className={cn("k-composer-file is-uploading", img && "dc-composer-file--img")} data-composer-attachment={item.tempId}>
                          {img && item.previewUrl && <img src={item.previewUrl} alt={item.filename} className="dc-composer-thumb" />}
                          <span className="k-composer-file-name" title={item.filename}>{item.filename}</span>
                          <span className="k-composer-file-size">Uploading…</span>
                          <button type="button" aria-label={`Remove ${item.filename}`} data-remove-attachment={item.tempId} onClick={() => removeAttachment(item.tempId)}>×</button>
                        </span>
                      );
                    })}
                  </div>
                )}

                <PostForm
                  ref={formRef}
                  action={`/direct-chats/${encodeURIComponent(state.id)}/reply`}
                  className="dc-composer-form"
                  onSubmit={onComposerSubmit}
                >
                  <input type="hidden" name="request" value={state.requestId} />
                  {hasReadyAttachments && <input type="hidden" name="prompt" value={combinedPrompt} />}
                  {canRestoreLast && (
                    <div className="dc-restore-row">
                      <KButton
                        sm
                        label="Use last message"
                        onClick={() => {
                          saveDraft(recordEdit(draft, lastTurn!.userPrompt));
                          textareaRef.current?.focus();
                        }}
                      />
                    </div>
                  )}
                  <label className="k-sr" htmlFor="direct-chat-reply">Message</label>
                  <textarea
                    ref={textareaRef}
                    id="direct-chat-reply"
                    className="k-composer-ta dc-composer-ta"
                    name={hasReadyAttachments ? undefined : "prompt"}
                    rows={1}
                    data-min="1"
                    data-max="8"
                    required={!hasReadyAttachments}
                    maxLength={20000}
                    placeholder={state.running ? "Send a follow-up…" : `Message ${state.providerLabel}… (/ for commands)`}
                    role="combobox"
                    aria-autocomplete="list"
                    aria-expanded={slashMenuOpen}
                    aria-controls={slashMenuOpen ? "direct-chat-slash-menu" : undefined}
                    aria-activedescendant={slashMenuOpen ? "direct-chat-slash-option-" + slashMatches[slashSafeIndex]!.name : undefined}
                    value={draft.text}
                    onChange={event => {
                      const val = event.target.value;
                      setSendError(null);
                      saveDraft(recordEdit(draft, val));
                      setSlashDismissed(false);
                      setSlashIndex(0);
                      if (!val.startsWith("/")) setTerminalHint(null);
                    }}
                    onKeyDown={onComposerKeyDown}
                    onPaste={onPaste}
                  />
                  <span className="dc-composer-submit">
                    <button
                      type="submit"
                      className={cn("k-send dc-send-btn", showStopOnly && "dc-send-hidden")}
                      aria-label={state.running ? "Queue follow-up" : "Send"}
                      title={state.running ? "Queue follow-up" : "Send"}
                      data-gate="1"
                      disabled={sendBlocked}
                      aria-disabled={sendBlocked || isEmpty ? true : undefined}
                      onClick={event => { if (sendBlocked || isEmpty) event.preventDefault(); }}
                    >
                      <KIcon name="send" />
                    </button>
                  </span>
                </PostForm>

                <div className="k-composer-bar dc-composer-bar">
                  <button
                    type="button"
                    className="k-composer-plus"
                    aria-label="Attach a file"
                    title="Attach a file"
                    disabled={switching}
                    onClick={() => fileInputRef.current?.click()}
                  >
                    <KIcon name="plus" />
                  </button>
                  <input
                    ref={fileInputRef}
                    type="file"
                    multiple
                    accept={DIRECT_ATTACHMENT_ACCEPT}
                    className="k-sr"
                    tabIndex={-1}
                    aria-hidden="true"
                    data-direct-chat-file-input=""
                    onChange={event => {
                      for (const file of Array.from(event.target.files ?? [])) attachFile(file);
                      event.target.value = "";
                    }}
                  />
                  <DirectChatHarnessPicker
                    agents={agents}
                    models={models}
                    provider={selectedProvider}
                    modelId={selectedModel}
                    effort={selectedEffort}
                    disabled={switching}
                    onSelect={next => void applyHarnessSwitch(next)}
                  />
                  <span className="k-grow" />
                  {state.running && (
                    <button
                      type="button"
                      className="k-send k-stop dc-stop-btn"
                      aria-label={stopping ? "Stopping…" : "Stop"}
                      title={stopping ? "Stopping…" : "Stop"}
                      disabled={stopping}
                      data-direct-chat-stop=""
                      onClick={() => { void stopTurn(); }}
                    >
                      <KIcon name="stop" />
                    </button>
                  )}
                </div>
              </div>

              <DirectChatProviderFix agents={agents} provider={selectedProvider} />
              {(attachError !== null || sendError !== null) && (
                <div className="k-composer-err k-err" role="alert">{attachError ?? sendError}</div>
              )}
            </div>
          </div>
        )}
        </div>
      </div>

      <ChangesPanel
        threadId={state.id}
        open={changesOpen}
        running={state.running}
        diff={state.diff}
        ships={state.ships}
        reviewAgain={state.reviewAgain}
        paths={paths}
        diffRef={diffRef}
        blocked={sendBlocked}
        sendComments={state.isLegacy ? null : queueFollowUp}
        onClose={() => setChangesOpen(false)}
        onJumpToFile={jumpToDiffOffset}
      />
    </div>
  );
}
