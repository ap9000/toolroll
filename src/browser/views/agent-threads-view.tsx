import { useTurnEscape } from "../turn-escape.js";
import { patchIndex, ReplyDiff } from "../reply-diff.js";
import { useMemo, useContext, useEffect, useRef, useState, type ReactElement } from "react";
import { keyed } from "../mutation-key.js";
import { KActs, KButton, KLinkButton, KNotice, KNote, KTextarea } from "../ui/kit/index.js";
import { FormToken, PostForm, ReauthProof, StepUpField } from "../ui/index.js";
import type { AgentsRead, DirectChatsList } from "../../contracts/engine-api.js";
import type {
  BrowserCodeNoticeView, BrowserCodeShippingView, BrowserCodeThreadView,
  BrowserDirectChatAgent, BrowserDirectChatDetailView, BrowserDirectChatModelItem, BrowserDirectChatShipView, BrowserDirectChatsListView,
} from "./extra-types.js";
import { DIRECT_CHAT_TERMINAL_URL, filterDirectChatSlashCommands, formatDirectChatContextMeter, type DirectChatSlashCommand } from "../../agent-thread/slash-commands.js";

function LinkedText({ text, paths }: { text: string; paths?: Map<string, number> }) {
  const pattern = /\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)|`([^`\n]+)`|\*\*([^*\n]+)\*\*|(https?:\/\/[^\s<>]+)/g;
  const parts: Array<string | ReactElement> = [];
  let end = 0;
  let key = 0;
  const content = (value: string) => paths?.size ? <ReplyDiff key={key++} text={value} paths={paths} direct={false} /> : value;
  for (const match of text.matchAll(pattern)) {
    if (match.index > end) parts.push(content(text.slice(end, match.index)));
    if (match[3] !== undefined) parts.push(<code key={key++}>{content(match[3])}</code>);
    else if (match[4] !== undefined) parts.push(<strong key={key++}>{content(match[4])}</strong>);
    else {
      const raw = match[2] ?? match[5]!;
      const url = raw.replace(/[.,;!?]+$/, "");
      parts.push(<a key={key++} href={url} target="_blank" rel="noopener noreferrer">{match[1] ?? url}</a>);
      if (raw.length > url.length) parts.push(raw.slice(url.length));
    }
    end = match.index + match[0].length;
  }
  if (end < text.length) parts.push(content(text.slice(end)));
  return <>{parts}</>;
}

// A provider may include a delay in its reply. Only repeat the stated duration,
// never a guessed reset time or the raw transport error.
function capacityProblem(provider: string, message: string) {
  if (/failed to fetch|networkerror|network request failed|connection timed out/i.test(message))
    return "Couldn’t reach " + provider + ". Check your connection and try again.";
  const limit = /rate.?limit|usage limit|too many requests|\b429\b/i.test(message);
  if (!limit && !/overloaded|server busy|provider busy|temporarily unavailable|at capacity/i.test(message)) return null;
  const delay = /(?:retry|try again) (?:after|in) (\d+(?:\.\d+)? ?(?:seconds?|minutes?|hours?|ms|s|m|h))\b/i.exec(message)?.[1];
  return provider + (limit ? " reached its usage limit." : " was busy.") + (delay ? " It suggested waiting " + delay + "." : " Try again later.");
}

function friendlyCodingError(message: string): string {
  return /already has an active writer/i.test(message)
    ? "This conversation is open in another Codex app. Close it there, then resume here."
    : capacityProblem("Codex", message) ?? message;
}

const CODE_ACTIVE_STATUSES = new Set(["starting", "working", "needs-input", "stopping"]);

export function CodeThreadView({ view }: { view: BrowserCodeThreadView }) {
  const csrf = useContext(FormToken);
  const [selected, setSelected] = useState(view.selected);
  const [error, setError] = useState(view.error ?? "");
  const [connection, setConnection] = useState("");
  const [prompt, setPrompt] = useState("");
  const [password, setPassword] = useState("");
  const [requestPasswords, setRequestPasswords] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [changes, setChanges] = useState<{ loaded: boolean; status: string; diff: string; truncated: boolean; error: string } | null>(null);
  const paths = useMemo(() => patchIndex(changes?.diff ?? ""), [changes?.diff]);
  const [changesBusy, setChangesBusy] = useState(false);
  const convRef = useRef<HTMLDivElement>(null);
  useTurnEscape(Boolean(selected && selected.turnId && CODE_ACTIVE_STATUSES.has(selected.status)), () =>
    document.querySelector<HTMLButtonElement>('#coding-controls [data-coding-form="stop"] button')?.click());

  useEffect(() => {
    setSelected(view.selected);
    setError(view.error ?? "");
    setChanges(null);
  }, [view]);

  useEffect(() => {
    if (selected === null) return;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const poll = async () => {
      if (disposed) return;
      try {
        const res = await fetch(`/code/${encodeURIComponent(selected.id)}/state?revision=${encodeURIComponent(String(selected.revision))}`, {
          headers: { accept: "application/json" }, credentials: "same-origin", cache: "no-store",
        });
        if (res.ok) {
          const data = await res.json() as { unchanged?: boolean; session?: { status: string; error?: string; model?: string | null; branch?: string; worktree?: string; nativeThreadId?: string | null; turnId?: string | null; deliveryReviewRequired?: boolean }; revision?: number; items?: { id: string; type: string; status?: string; text: string }[]; requests?: NonNullable<BrowserCodeThreadView["selected"]>["requests"] };
          if (data.unchanged !== true && data.session) {
            const s = data.session;
            const reqs = data.requests ?? [];
            const labels: Record<string, string> = {
              starting: "Starting Codex", ready: "Ready", working: "Working",
              "needs-input": reqs.some(r => r.kind !== "questions") ? "Permission needed" : "Needs your answer",
              stopping: "Stopping", interrupted: "Stopped", failed: "Stopped with an error",
              uncertain: "Delivery not confirmed", closed: "Session closed",
            };
            setSelected(prev => prev === null ? null : {
              ...prev,
              status: s.status,
              statusLabel: labels[s.status] ?? "Status unavailable",
              nativeThreadId: s.nativeThreadId ?? prev.nativeThreadId,
              turnId: s.turnId ?? null,
              deliveryReviewRequired: Boolean(s.deliveryReviewRequired),
              revision: data.revision ?? prev.revision,
              items: data.items ?? prev.items,
              requests: reqs,
            });
            if (s.error) setError(s.error);
          }
          setConnection("");
        }
      } catch {
        if (!disposed) setConnection("Connection lost. Reconnecting…");
      } finally {
        if (!disposed) timer = setTimeout(poll, CODE_ACTIVE_STATUSES.has(selected.status) ? 1000 : 5000);
      }
    };
    timer = setTimeout(poll, CODE_ACTIVE_STATUSES.has(selected.status) ? 1000 : 5000);
    return () => { disposed = true; clearTimeout(timer); };
  }, [selected?.id, selected?.revision, selected?.status]);

  const loadChanges = async () => {
    if (selected === null || changesBusy) return;
    setChangesBusy(true);
    try {
      const res = await fetch(`/code/${encodeURIComponent(selected.id)}/changes`, {
        method: "POST", headers: keyed({ accept: "application/json" }),
        body: new URLSearchParams({ csrf }), credentials: "same-origin", cache: "no-store",
      });
      if (!res.ok) throw new Error();
      const data = await res.json() as { status?: string; diff?: string; truncated?: boolean };
      setChanges({ loaded: true, status: data.status ?? "", diff: data.diff ?? "", truncated: Boolean(data.truncated), error: "" });
    } catch {
      setChanges({ loaded: true, status: "", diff: "", truncated: false, error: "Couldn’t load changes. Check your connection and refresh." });
    } finally {
      setChangesBusy(false);
    }
  };

  const selectedRepo = selected?.repo ?? view.project;
  const newUrl = `/code${selectedRepo ? `?project=${encodeURIComponent(selectedRepo)}` : ""}`;
  const friendlyErr = friendlyCodingError(error);
  const blocked = selected !== null && (!selected.nativeThreadId || !["ready", "working", "failed", "interrupted"].includes(selected.status));
  const messages = selected?.items.filter(item => item.type !== "reasoning") ?? [];
  const itemTitle = (type: string) => ({ commandExecution: "Command", fileChange: "File changes", mcpToolCall: "Tool", reasoning: "Reasoning", plan: "Plan", error: "Error" }[type] ?? "Activity");

  return (
    <>
      <p className="problem" role="status" data-deprecated="session">{view.deprecatedNotice}</p>
      <section
        className="coding-workspace"
        data-coding-session={selected?.id ?? ""}
        data-coding-owner={view.owner}
        data-coding-project={selectedRepo ?? view.projects[0]?.path ?? ""}
        data-coding-status={selected?.status ?? ""}
        data-coding-native-thread={String(Boolean(selected?.nativeThreadId))}
        data-coding-revision={selected?.revision ?? -1}
      >
        <aside className="coding-sidebar">
          <div className="coding-sidebar-top">
            <h2>Sessions</h2>
            {selected !== null && <a className="coding-link-button" href={newUrl}>New session</a>}
          </div>
          <nav className="coding-session-list" aria-label="Coding sessions">
            <ul>
              {view.sessions.length === 0 ? <li className="coding-meta">No sessions yet.</li> : view.sessions.map(s => (
                <li key={s.id}>
                  <a href={`/code/${encodeURIComponent(s.id)}`} aria-current={selected?.id === s.id ? "page" : undefined}>
                    <span>{s.title}</span>
                    <small>{s.projectName} · <span data-coding-status-for={s.id}>{selected?.id === s.id ? selected.statusLabel : s.statusLabel}</span></small>
                  </a>
                </li>
              ))}
            </ul>
          </nav>
          <details className="coding-mobile-sessions">
            <summary>Sessions{view.sessions.length > 0 ? ` (${view.sessions.length})` : ""}</summary>
            <nav aria-label="Coding sessions">
              <ul>
                {view.sessions.length === 0 ? <li className="coding-meta">No sessions yet.</li> : view.sessions.map(s => (
                  <li key={s.id}><a href={`/code/${encodeURIComponent(s.id)}`}>{s.title}</a></li>
                ))}
              </ul>
            </nav>
          </details>
        </aside>

        <div className="coding-main">
          {error !== "" && (
            <div id="coding-error" className="coding-notice" role="alert">
              {friendlyErr}
              {friendlyErr !== error && <details><summary>Technical details</summary><pre>{error}</pre></details>}
            </div>
          )}
          {connection !== "" && <p id="coding-connection" className="coding-meta" role="status">{connection}</p>}

          {selected === null ? (
            <>
              <header className="coding-header"><h1>Build with Codex</h1></header>
              {!view.available && <p className="coding-notice">Codex is unavailable on this installation. Install and sign in to Codex on the host to start coding.</p>}
              {view.projects.length === 0 ? (
                <div className="coding-empty"><p>Add a project to start coding.</p><a className="coding-link-button" href="/projects">Open projects</a></div>
              ) : (
                <PostForm action="/code/start" className="coding-start" data-coding-form="start" onSubmit={() => setBusy(true)}>
                  <input type="hidden" name="requestId" value={view.requestId} />
                  <label>Project
                    <select name="repo" required defaultValue={selectedRepo ?? view.projects[0]?.path}>
                      {view.projects.map(p => <option key={p.path} value={p.path}>{p.name}</option>)}
                    </select>
                  </label>
                  <label>What would you like to change?
                    <textarea name="prompt" rows={5} required maxLength={24000} placeholder="Describe the result you want…" value={prompt} onChange={e => setPrompt(e.target.value)} />
                  </label>
                  <details className="coding-options">
                    <summary>Session options</summary>
                    <label>Title <span className="coding-meta">Optional</span><input name="title" maxLength={160} autoComplete="off" /></label>
                    <label>Model <span className="coding-meta">Optional; uses the installed default</span><input name="model" maxLength={120} placeholder="Installed default" autoComplete="off" /></label>
                  </details>
                  <p className="coding-terms">Codex uses this installation’s login and edits a separate copy of this project. It can run commands and read files outside the project. Connected tools (MCP servers) keep their own access to this computer and connected services. Additional command and file access requires your approval.</p>
                  <StepUpField proof="approval" value={password} onChange={setPassword} label="Password to start" />
                  <button type="submit" disabled={!view.available || busy}>Start coding</button>
                </PostForm>
              )}
            </>
          ) : (
            <>
              <header className="coding-header">
                <div>
                  <h1>{selected.title}</h1>
                  <p className="coding-meta">{selected.projectName} · Codex{selected.model ? ` · ${selected.model}` : ""}</p>
                </div>
                <details className="coding-session-detail">
                  <summary aria-label="Session details">Details</summary>
                  <dl>
                    <dt>Branch</dt><dd>{selected.branch}</dd>
                    <dt>Worktree</dt><dd>{selected.worktree}</dd>
                    <dt>Native session</dt><dd>{selected.nativeThreadId ?? "Not established"}</dd>
                    {selected.initialPrompt !== null && <><dt>Initial request</dt><dd className="coding-text">{selected.initialPrompt}</dd></>}
                  </dl>
                </details>
              </header>

              <div className="coding-state-row">
                <p id="coding-state" role="status">{selected.statusLabel}</p>
                <div id="coding-controls">
                  {CODE_ACTIVE_STATUSES.has(selected.status) && selected.turnId !== null ? (
                    <PostForm action={`/code/${encodeURIComponent(selected.id)}/stop`} data-coding-form="stop">
                      <button className="coding-secondary" disabled={selected.status === "stopping"}>Stop</button>
                    </PostForm>
                  ) : selected.status === "uncertain" ? (
                    <PostForm action={`/code/${encodeURIComponent(selected.id)}/${selected.deliveryReviewRequired ? "continue" : "recover"}`} data-coding-form="recover">
                      <button>{selected.deliveryReviewRequired ? (selected.nativeThreadId ? "Continue with saved work" : "Keep work and close session") : "Check saved session"}</button>
                    </PostForm>
                  ) : (selected.nativeThreadId !== null && (selected.status === "failed" || selected.status === "interrupted")) && (
                    <PostForm action={`/code/${encodeURIComponent(selected.id)}/resume`} data-coding-form="resume">
                      <button>Resume session</button>
                    </PostForm>
                  )}
                </div>
              </div>

              <div id="coding-requests">
                {selected.requests.map(req => {
                  const isQ = req.kind === "questions";
                  return (
                    <section key={req.id} className="coding-request" data-coding-request={req.id}>
                      <h3>{req.title || (isQ ? "Your answer" : "Allow extra access?")}</h3>
                      <PostForm action={`/code/${encodeURIComponent(selected.id)}/answer`} data-coding-form="answer">
                        <input type="hidden" name="requestId" value={req.id} />
                        {isQ ? req.questions.map((q, idx) => (
                          <label key={q.id}>
                            {q.question}
                            <input type="text" name={`question:${q.id}`} list={q.options.length > 0 ? `coding-options-${req.id}-${idx}` : undefined} required autoComplete="off" />
                            {q.options.length > 0 && (
                              <datalist id={`coding-options-${req.id}-${idx}`}>
                                {q.options.map((o, oi) => <option key={oi} value={o.label}>{o.description}</option>)}
                              </datalist>
                            )}
                          </label>
                        )) : (
                          <>
                            <pre className="coding-permission-detail">{req.detail}</pre>
                            <StepUpField
                              proof="monitoring"
                              value={requestPasswords[req.id] ?? ""}
                              onChange={v => setRequestPasswords(prev => ({ ...prev, [req.id]: v }))}
                              label="Password to approve this request"
                            />
                          </>
                        )}
                        <div className="coding-actions">
                          <button type="submit" name="decision" value="accept">{isQ ? "Send answer" : "Approve access"}</button>
                          <button type="submit" name="decision" value="decline" formNoValidate className="coding-secondary">{isQ ? "Cancel question" : "Decline"}</button>
                        </div>
                      </PostForm>
                    </section>
                  );
                })}
              </div>

              <div ref={convRef} id="coding-conversation" className="coding-conversation" tabIndex={0} aria-label="Conversation" hidden={selected.status === "closed" && messages.length === 0}>
                {messages.length === 0 ? <p className="coding-meta coding-no-messages">No messages yet.</p> : messages.map(item => {
                  const role = item.type === "user" || item.type === "userMessage" ? "You"
                    : item.type === "agent" || item.type === "assistant" || item.type === "agentMessage" ? "Codex" : null;
                  if (role !== null) {
                    return (
                      <article key={item.id} className={`coding-message${role === "You" ? " coding-user" : ""}`} data-coding-item={item.id}>
                        <strong>{role}</strong>
                        <div className="coding-text">{role === "You" ? <LinkedText text={item.text} /> : <LinkedText text={item.text} paths={paths} />}</div>
                      </article>
                    );
                  }
                  return (
                    <details key={item.id} className="coding-tool" data-coding-item={item.id}>
                      <summary>{itemTitle(item.type)}{item.status ? <span className="coding-meta"> · {item.status}</span> : null}</summary>
                      <pre>{item.text}</pre>
                    </details>
                  );
                })}
              </div>

              <PostForm action={`/code/${encodeURIComponent(selected.id)}/send`} data-coding-form="send" className="coding-composer" hidden={selected.status === "closed"}>
                <input type="hidden" name="requestId" value={view.requestId} />
                <label htmlFor="coding-prompt">Message Codex</label>
                <textarea id="coding-prompt" name="prompt" rows={2} maxLength={24000} required placeholder="Describe a change or ask about the result…" value={prompt} onChange={e => setPrompt(e.target.value)} />
                <div className="coding-actions">
                  <button type="submit" disabled={blocked}>{selected.status === "working" ? "Send update" : "Send message"}</button>
                </div>
              </PostForm>

              <details id="coding-changes" className="coding-changes" onToggle={e => { if (e.currentTarget.open && changes === null) void loadChanges(); }}>
                <summary>Changes</summary>
                <div id="coding-change-content">
                  {changes === null ? <p className="coding-meta">Open to load the current changes.</p>
                    : changes.error !== "" ? <p className="coding-meta">{changes.error}</p>
                    : (
                      <>
                        <p className="coding-meta">{changes.diff ? "Changes since this session started." : changes.status ? "Changed files are listed below." : "No file changes."}</p>
                        {changes.status !== "" && (
                          <ul>
                            {changes.status.split("\n").filter(l => l.trim()).map((line, i) => {
                              const code = line.slice(0, 2);
                              const label = code.includes("?") || code.includes("A") ? "Added" : code.includes("D") ? "Removed" : code.includes("R") ? "Renamed" : "Modified";
                              return <li key={i}>{label}: {line.slice(3)}</li>;
                            })}
                          </ul>
                        )}
                        {changes.diff !== "" && <pre data-patch="" tabIndex={0} aria-label="Current diff">{changes.diff}</pre>}
                        {changes.truncated && <p>This diff is shortened. Inspect the complete changes in the worktree before shipping.</p>}
                      </>
                    )}
                </div>
                <button type="button" id="coding-refresh-changes" className="coding-secondary" disabled={changesBusy} onClick={() => void loadChanges()}>Refresh changes</button>
                <p id="coding-shipping" hidden={selected.status === "closed" || selected.status === "uncertain"}>
                  <PostForm action={`/code/${encodeURIComponent(selected.id)}/ship/preview`}>
                    <button type="submit" className="coding-link-button">Review for shipping</button>
                  </PostForm>
                </p>
              </details>
            </>
          )}
        </div>
      </section>
    </>
  );
}

export function CodeShippingView({ view }: { view: BrowserCodeShippingView }) {
  if (view.mode === "confirm") {
    return (
      <section className="coding-workspace coding-handoff">
        <h1>Review for shipping</h1>
        <p>{view.title}</p>
        <PostForm action={`/code/${encodeURIComponent(view.sessionId)}/ship/preview`}>
          <button type="submit">Review the committed change</button>
        </PostForm>
        <p><a href={`/code/${encodeURIComponent(view.sessionId)}`}>Back to coding</a></p>
      </section>
    );
  }
  const screenshotsMissing = view.error?.startsWith("Review screenshots are not ready.") === true;
  return (
    <section className="coding-workspace coding-handoff" data-coding-session="">
      <h1>Review for shipping</h1>
      <p>{view.title}</p>
      {view.error !== null && (screenshotsMissing ? (
        <>
          <p className="coding-notice" role="alert">Screenshots needed. Ask Codex to capture and commit them, then try again.</p>
          <details><summary>Technical details</summary><p>{view.error}</p></details>
        </>
      ) : <p className="coding-notice" role="alert">{view.error}</p>)}
      <PostForm action={`/code/${encodeURIComponent(view.sessionId)}/ship`} className="coding-start">
        <input type="hidden" name="base" value={view.base} />
        <input type="hidden" name="candidate" value={view.candidate} />
        <input type="hidden" name="title" value={view.title} />
        <label>Outcome<textarea name="goal" rows={4} required maxLength={16000} defaultValue={view.goal} /></label>
        <label>Checks for review<textarea name="acceptance" rows={4} required maxLength={16000} placeholder="One observable result per line" defaultValue={view.acceptance} /></label>
        <label className="coding-check">
          <input type="checkbox" name="visual" value="yes" defaultChecked={view.visual} />
          Include desktop and phone screenshots
        </label>
        <details>
          <summary>{view.changedPaths.length} {view.changedPaths.length === 1 ? "changed file" : "changed files"} · commit {view.candidate.slice(0, 8)}</summary>
          <ul>{view.changedPaths.map(p => <li key={p}><code>{p}</code></li>)}</ul>
          <p className="coding-meta">Review covers the complete change from {view.base} to {view.candidate}.</p>
        </details>
        <p className="coding-terms">Verification and publication use this project’s existing approval process.</p>
        <button type="submit">Create review task</button>
      </PostForm>
      <p><a href={`/code/${encodeURIComponent(view.sessionId)}`}>Back to coding</a></p>
    </section>
  );
}

export function CodeNoticeView({ view }: { view: BrowserCodeNoticeView }) {
  return (
    <div data-kit-page="">
      <h1>{view.heading}</h1>
      <p>{view.message}</p>
      <a className="k-link" href={view.backHref}>{view.backLabel}</a>
    </div>
  );
}

/** The agents a picker offers: the server's inventory (server/direct-chat.ts directChatAgentsOf), or, from an older
 * console that sends none, one per agent its models name. Ids stay exactly as the server sent them. */
function chatAgentsOf(agents: readonly BrowserDirectChatAgent[] | undefined, models: readonly BrowserDirectChatModelItem[]): readonly BrowserDirectChatAgent[] {
  if (agents !== undefined && agents.length > 0) return agents;
  return [...new Set(models.map(m => m.provider))].map(id => ({ id, label: id.charAt(0).toUpperCase() + id.slice(1), ready: true, mark: null, reason: null, fix: null }));
}

/** An agent's fix on a line of its own: the command to run, and any words after it ("pi, then /login",
 * "qwen (then /auth)") outside the code. */
function FixCommand({ fix }: { fix: string }) {
  const found = [fix.indexOf(", "), fix.indexOf(" (")].filter(at => at > 0);
  const at = found.length === 0 ? -1 : Math.min(...found);
  const command = at === -1 ? fix : fix.slice(0, at);
  return <span className="block">Run <code className="k-mono wrap-anywhere">{command}</code>{at === -1 ? "" : `${fix.slice(at)}.`}</span>;
}

/** An effort level as a person reads it: "Extra high", never "xhigh". */
function effortWords(effort: string): string {
  return effort === "xhigh" ? "Extra high" : effort.charAt(0).toUpperCase() + effort.slice(1);
}

function agentLabel(agents: readonly BrowserDirectChatAgent[], id: string): string {
  return agents.find(a => a.id === id)?.label ?? id;
}

function DirectChatHarnessPicker({
  agents,
  models,
  provider,
  modelId,
  effort,
  disabled,
  onSelect,
}: {
  agents: readonly BrowserDirectChatAgent[];
  models: readonly BrowserDirectChatModelItem[];
  provider: string;
  modelId: string;
  effort: string;
  disabled?: boolean;
  onSelect: (next: { provider: string; modelId: string; effort: string }) => void;
}) {
  const providerModels = models.filter(m => m.provider === provider);
  const chosen = agents.find(a => a.id === provider);
  // An agent that can't chat yet shows why and its fix; its models wait until it can. A ready one may say how to run it
  // better (Gemini before its check: "check it first", for Toolroll's sandbox and project tools).
  const unready = chosen !== undefined && !chosen.ready;
  const said = chosen !== undefined && chosen.reason !== null ? chosen : null;
  const currentModel = providerModels.find(m => m.id === modelId) ?? providerModels[0] ?? null;
  const efforts = currentModel?.efforts ?? [];
  return (
    <div className="k-form max-w-2xl" data-direct-chat-harness-picker="">
      <div className="k-field">
        <label className="k-label" htmlFor="dc-agent-select">Agent</label>
        <span className="k-selw wide">
          <select
            id="dc-agent-select"
            className="k-sel"
            data-direct-chat-agents=""
            value={provider}
            disabled={disabled}
            aria-describedby={said !== null ? "dc-agent-fix" : undefined}
            onChange={e => {
              const next = e.target.value;
              if (next === "add-provider") {
                window.open("/settings/agents#providers", "_blank", "noopener");
                return;
              }
              const firstForAgent = models.find(m => m.provider === next);
              onSelect({ provider: next, modelId: firstForAgent?.id ?? "", effort: firstForAgent?.defaultEffort ?? "high" });
            }}
          >
            {agents.map(agent => (
              <option key={agent.id} value={agent.id} data-direct-chat-agent={agent.id} data-direct-chat-agent-ready={agent.ready ? "yes" : "no"}>
                {agent.mark === null ? agent.label : `${agent.label} (${agent.mark})`}
              </option>
            ))}
            <option value="add-provider">Add a provider…</option>
          </select>
        </span>
        {said !== null && (
          <p className="k-note" id="dc-agent-fix" data-direct-chat-provider-fix="">
            {said.reason}{said.fix !== null && <FixCommand fix={said.fix} />}
          </p>
        )}
      </div>
      <div className="grid gap-3 sm:grid-cols-2">
        <div className="k-field">
          <label className="k-label" htmlFor="dc-model-select">Model</label>
          <span className="k-selw wide">
            <select
              id="dc-model-select"
              className="k-sel"
              data-direct-chat-model-select=""
              value={currentModel?.id ?? modelId}
              disabled={disabled || unready}
              onChange={e => {
                const nextId = e.target.value;
                const opt = providerModels.find(m => m.id === nextId);
                onSelect({ provider, modelId: nextId, effort: opt?.defaultEffort ?? effort });
              }}
            >
              {providerModels.length > 0 ? (
                providerModels.map(m => <option key={m.id} value={m.id}>{m.label}</option>)
              ) : (
                <option value={modelId || "default"}>{modelId || "Default"}</option>
              )}
            </select>
          </span>
        </div>
        {efforts.length > 0 && (
          <div className="k-field">
            <label className="k-label" htmlFor="dc-effort-select">Effort</label>
            <span className="k-selw wide">
              <select
                id="dc-effort-select"
                className="k-sel"
                data-direct-chat-effort-select=""
                value={efforts.includes(effort) ? effort : (currentModel?.defaultEffort ?? efforts[0] ?? "")}
                disabled={disabled || unready}
                onChange={e => onSelect({ provider, modelId: currentModel?.id ?? modelId, effort: e.target.value })}
              >
                {efforts.map(eff => <option key={eff} value={eff}>{effortWords(eff)}</option>)}
              </select>
            </span>
          </div>
        )}
      </div>
    </div>
  );
}

export function DirectChatsListView({ view }: { view: BrowserDirectChatsListView }) {
  const csrf = useContext(FormToken);
  const [models, setModels] = useState(view.models ?? []);
  const [inventory, setInventory] = useState(view.agents);
  const agents = chatAgentsOf(inventory, models);
  const projects = view.projects ?? [];
  const firstAgent = (agents.find(a => a.ready) ?? agents[0])?.id ?? "claude";
  const [provider, setProvider] = useState(firstAgent);
  const [modelId, setModelId] = useState(() => models.find(m => m.provider === firstAgent)?.id ?? "");
  const [effort, setEffort] = useState(() => models.find(m => m.provider === firstAgent)?.defaultEffort ?? "high");
  const [project, setProject] = useState(() => projects[0]?.path ?? "");
  const [prompt, setPrompt] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pickerProject, setPickerProject] = useState<string | null>(null);
  const [pickerVersion, setPickerVersion] = useState(0);

  useEffect(() => {
    const request = new AbortController();
    const query = new URLSearchParams({ project });
    setPickerProject(null);
    void Promise.all([
      fetch(`/engine/direct-chats?${query}`, { signal: request.signal }),
      fetch(`/engine/agents?${query}`, { signal: request.signal }),
    ]).then(async ([catalog, inventory]) => {
      if (!catalog.ok || !inventory.ok) throw new Error();
      const list = await catalog.json() as DirectChatsList, read = await inventory.json() as AgentsRead;
      if (request.signal.aborted) return;
      setModels(list.models);
      setInventory(read.agents.flatMap(one => one.chat?.supported ? [{ id: one.id, label: view.agents?.find(agent => agent.id === one.id)?.label ?? one.name, ...one.chat }] : []));
      setModelId(current => list.models.some(m => m.provider === provider && m.id === current) ? current : list.models.find(m => m.provider === provider)?.id ?? "");
      setPickerProject(project);
      setError(null);
    }).catch(() => { if (!request.signal.aborted) setError("Couldn’t load this project’s agents. Check your connection."); });
    return () => request.abort();
  }, [project, provider, pickerVersion]);

  const chosenUnready = agents.find(a => a.id === provider)?.ready === false || pickerProject !== project;
  const pickerFailed = pickerProject !== project && error !== null;

  async function startChat(e: React.FormEvent) {
    e.preventDefault();
    if (pickerFailed) { setError(null); setPickerVersion(version => version + 1); return; }
    if (!prompt.trim() || !project || busy || chosenUnready) return;
    setBusy(true);
    setError(null);
    try {
      const body = new URLSearchParams({
        csrf,
        project,
        provider,
        model: modelId,
        effort,
        prompt: prompt.trim(),
        request: view.requestId ?? "",
      });
      const res = await fetch("/engine/direct-chats", {
        method: "POST",
        headers: keyed({ "content-type": "application/x-www-form-urlencoded", accept: "application/json" }),
        body: body.toString(),
      });
      const data = await res.json().catch(() => ({})) as { ok?: boolean; threadId?: string; error?: string };
      if (res.ok && data.ok && data.threadId) {
        window.location.href = `/direct-chats/${encodeURIComponent(data.threadId)}`;
        return;
      }
      setError(data.error ?? "Could not start Direct Chat.");
    } catch {
      setError("Could not reach the Toolroll console.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div data-kit-page="">
      <h1>Direct Chats</h1>
      {view.problem !== null ? (
        <>
          <KNotice>{view.problem}</KNotice>
          <p><a className="k-link" href="/direct-chats">All Direct Chats</a></p>
        </>
      ) : (
        <>
          {projects.length > 0 && (
            <form className="card k-form max-w-2xl" onSubmit={e => void startChat(e)} data-direct-chat-new-composer="">
              <DirectChatHarnessPicker
                agents={agents}
                models={models}
                provider={provider}
                modelId={modelId}
                effort={effort}
                disabled={busy}
                onSelect={next => { setProvider(next.provider); setModelId(next.modelId); setEffort(next.effort); }}
              />
              <div className="k-field">
                <label className="k-label" htmlFor="dc-new-project">Project</label>
                <span className="k-selw wide">
                  <select id="dc-new-project" className="k-sel" value={project} onChange={e => setProject(e.target.value)} disabled={busy}>
                    {projects.map(p => <option key={p.path} value={p.path}>{p.name}</option>)}
                  </select>
                </span>
              </div>
              <div className="k-field">
                <label className="k-label" htmlFor="dc-new-prompt">Message</label>
                <KTextarea id="dc-new-prompt" rows={3} value={prompt} onChange={e => setPrompt(e.target.value)} required maxLength={20000} disabled={busy} placeholder="Ask about the project or describe a change…" />
              </div>
              {error !== null && <KNotice>{error}</KNotice>}
              <KActs>
                <KButton variant="primary" type="submit" formNoValidate={pickerFailed} label={pickerFailed ? "Retry agents" : busy ? "Starting…" : `Start with ${agentLabel(agents, provider)}`} disabled={busy || (!pickerFailed && chosenUnready)} />
              </KActs>
            </form>
          )}
          {view.threads.length === 0 ? (
            <p>No Direct Chats yet. Ask the lead in Chat to start one in a project.</p>
          ) : (
            <ul className="k-list" data-direct-chats="">
              {view.threads.map(t => (
                <li key={t.id} className="k-row" data-direct-chat={t.id}>
                  <a className="k-link" href={`/direct-chats/${encodeURIComponent(t.id)}`}><b>{t.title || "Direct Chat"}</b></a>{" "}
                  <span className="k-note">
                    {t.project} · {t.providerLabel ?? agentLabel(agents, t.provider)}
                    {t.running ? " · Working" : t.statusLabel !== null ? ` · ${t.statusLabel}` : ""}
                    {t.changedFilesCount > 0 ? ` · ${t.changedFilesCount} ${t.changedFilesCount === 1 ? "file" : "files"} changed` : ""}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </>
      )}
    </div>
  );
}

import { recordEdit, restoreHistory, undoKey, type TextDraft } from "../draft-history.js";

const directDraftKey = (thread: string) => "toolroll.direct-draft:" + thread;

const directPrompt = (text: string) => text.replace(/\r\n/g, "\n").trim();

function DirectReply({ view }: { view: BrowserDirectChatDetailView }) {
  const key = directDraftKey(view.id);
  const [draft, setDraft] = useState<TextDraft>({ text: "" });
  const [dismissed, setDismissed] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);
  const [terminalHint, setTerminalHint] = useState<DirectChatSlashCommand | null>(null);
  useEffect(() => {
    try {
      const row = JSON.parse(sessionStorage.getItem(key) ?? "null");
      if (typeof row?.text !== "string" || row.text.length > 20000) return;
      if (row.submitted && view.turns.some(t => t.requestId === row.submitted && directPrompt(t.userPrompt) === directPrompt(row.text))) {
        sessionStorage.removeItem(key);
        setDraft({ text: "" });
      } else setDraft({ text: row.text, ...restoreHistory(row, 20000) });
    } catch { /* Keep the in-memory draft. */ }
  }, [key, view.turns]);
  function save(next: TextDraft) {
    setDraft(next);
    try { sessionStorage.setItem(key, JSON.stringify(next)); } catch { /* Keep the in-memory draft. */ }
  }
  const slashCatalog = view.slashCommands ?? [];
  const slashQuery = !dismissed && slashCatalog.length > 0 && /^\/[^\s]*$/.test(draft.text) ? draft.text.slice(1) : null;
  const slashMatches = useMemo(
    () => slashQuery === null ? [] : filterDirectChatSlashCommands(slashCatalog, slashQuery),
    [slashCatalog, slashQuery],
  );
  const menuOpen = slashQuery !== null && slashMatches.length > 0;
  const safeIndex = menuOpen ? Math.min(activeIndex, slashMatches.length - 1) : 0;
  const slashMenuRef = useRef<HTMLDivElement>(null);
  // Keep the keyboard-highlighted option visible when the list is taller than the menu.
  useEffect(() => {
    if (!menuOpen) return;
    slashMenuRef.current?.querySelector<HTMLElement>('[aria-selected="true"]')?.scrollIntoView({ block: "nearest" });
  }, [menuOpen, safeIndex]);

  function pickCommand(cmd: DirectChatSlashCommand) {
    const nextText = cmd.opensInTerminal ? `/${cmd.name}` : `/${cmd.name} `;
    save(recordEdit(draft, nextText));
    setDismissed(true);
    setActiveIndex(0);
    setTerminalHint(cmd.opensInTerminal ? cmd : null);
    const el = document.getElementById("direct-chat-reply") as HTMLTextAreaElement | null;
    if (el) {
      el.focus();
      requestAnimationFrame(() => el.setSelectionRange(nextText.length, nextText.length));
    }
  }

  const last = view.turns.at(-1);
  return <>
    {last?.errorText && !draft.text && !view.queuedFollowUp && last.userPrompt && last.userPrompt.length <= 20000 &&
      <KButton sm label="Use last message" onClick={() => {
        save(recordEdit(draft, last.userPrompt));
        document.getElementById("direct-chat-reply")?.focus();
      }} />}
    <div style={{ position: "relative" }}>
      <KTextarea
        id="direct-chat-reply"
        name="prompt"
        rows={3}
        required
        maxLength={20000}
        role="combobox"
        aria-autocomplete="list"
        aria-expanded={menuOpen}
        aria-controls={menuOpen ? "direct-chat-slash-menu" : undefined}
        aria-activedescendant={menuOpen ? "direct-chat-slash-option-" + slashMatches[safeIndex]!.name : undefined}
        value={draft.text}
        onChange={event => {
          const val = event.target.value;
          save(recordEdit(draft, val));
          setDismissed(false);
          setActiveIndex(0);
          if (!val.startsWith("/")) setTerminalHint(null);
        }}
        onKeyDown={event => {
          if (menuOpen && !event.nativeEvent.isComposing) {
            if (event.key === "ArrowDown") {
              event.preventDefault();
              setActiveIndex(i => (i + 1) % slashMatches.length);
              return;
            }
            if (event.key === "ArrowUp") {
              event.preventDefault();
              setActiveIndex(i => (i - 1 + slashMatches.length) % slashMatches.length);
              return;
            }
            if (event.key === "Enter" || event.key === "Tab") {
              event.preventDefault();
              pickCommand(slashMatches[safeIndex]!);
              return;
            }
            if (event.key === "Escape") {
              event.preventDefault();
              setDismissed(true);
              return;
            }
          }
          undoKey(event, draft, save);
        }}
      />
      {menuOpen && (
        <div
          ref={slashMenuRef}
          id="direct-chat-slash-menu"
          role="listbox"
          aria-label="Slash commands"
          data-direct-chat-slash-menu=""
          style={{
            marginTop: 6,
            border: "1px solid var(--tr-border, #d0d7de)",
            borderRadius: "var(--tr-radius-card, 8px)",
            background: "var(--tr-surface-paper, var(--tr-surface-window, #fff))",
            maxHeight: 264,
            overflowY: "auto",
            padding: 4,
          }}
        >
          {slashMatches.map((cmd, idx) => {
            const selected = idx === safeIndex;
            return (
              <button
                key={cmd.name}
                type="button"
                id={"direct-chat-slash-option-" + cmd.name}
                role="option"
                tabIndex={-1}
                aria-selected={selected}
                data-slash-option={cmd.name}
                onMouseDown={e => e.preventDefault()}
                onMouseEnter={() => setActiveIndex(idx)}
                onClick={() => pickCommand(cmd)}
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: 10,
                  width: "100%",
                  minHeight: 44,
                  padding: "8px 10px",
                  border: 0,
                  borderRadius: 6,
                  textAlign: "left",
                  cursor: "pointer",
                  background: selected ? "var(--tr-selection, rgba(127,127,127,0.14))" : "transparent",
                  color: "inherit",
                  font: "inherit",
                }}
              >
                <span style={{ minWidth: 0 }}>
                  <span className="k-mono" style={{ fontWeight: 600 }}>/{cmd.name}</span>
                  {cmd.argsHint && <span className="k-note" style={{ marginLeft: 6 }}>{cmd.argsHint}</span>}
                  <span className="k-note" style={{ display: "block", fontSize: "0.85em" }}>{cmd.description}</span>
                </span>
                {(cmd.kind === "skill" || cmd.opensInTerminal) && (
                  <span className="k-note" style={{ fontSize: "0.78em", whiteSpace: "nowrap" }}>
                    {cmd.opensInTerminal ? "terminal" : "skill"}
                  </span>
                )}
              </button>
            );
          })}
        </div>
      )}
    </div>
    {terminalHint && (
      <p className="k-note" data-direct-chat-terminal-hint="">
        <code>/{terminalHint.name}</code> runs interactively in the CLI.{" "}
        <a className="k-link" href={DIRECT_CHAT_TERMINAL_URL}>Open Terminal</a>
      </p>
    )}
  </>;
}

export function DirectChatDetailView({ view }: { view: BrowserDirectChatDetailView }) {
  const paths = useMemo(() => patchIndex(view.diff.diffText), [view.diff.diffText]);
  const csrf = useContext(FormToken);
  const models = view.models ?? [];
  const agents = chatAgentsOf(view.agents, models);
  // The picker shows the entry the chat sits under (a Gemini chat's is Gemini's, whichever way it runs).
  const activeProvider = view.pickerProvider ?? view.provider ?? "claude";
  const initialQueued = view.queuedSwitch ?? null;
  const [selectedProvider, setSelectedProvider] = useState<string>(initialQueued?.pickerProvider ?? initialQueued?.provider ?? activeProvider);
  const [selectedModel, setSelectedModel] = useState(initialQueued?.modelId ?? view.modelId);
  const [selectedEffort, setSelectedEffort] = useState(initialQueued?.effort ?? view.effort ?? "high");
  const [queuedSwitch, setQueuedSwitch] = useState(initialQueued);
  const [switchStatus, setSwitchStatus] = useState<string | null>(null);
  const [switchError, setSwitchError] = useState<string | null>(null);
  const [switching, setSwitching] = useState(false);

  const selectedUnready = agents.find(a => a.id === selectedProvider)?.ready === false;

  const [stopping, setStopping] = useState(false);
  async function stopTurn() {
    if (stopping) return;
    setStopping(true);
    try {
      const response = await fetch(`/engine/direct-chats/${encodeURIComponent(view.id)}/stop`, {
        method: "POST", headers: keyed({ accept: "application/json" }), body: new URLSearchParams({ csrf }),
      });
      if (!response.ok || !(await response.json()).ok) throw new Error();
      window.location.reload();
    } catch {
      setSwitchError("Couldn’t stop this turn. Refresh and try again.");
      setStopping(false);
    }
  }
  useTurnEscape(view.running && !stopping, () => { void stopTurn(); });
  async function applyHarnessSwitch(next: { provider: string; modelId: string; effort: string }) {
    setSelectedProvider(next.provider);
    setSelectedModel(next.modelId);
    setSelectedEffort(next.effort);
    // An agent that can't chat yet is shown with its fix (the picker), never switched to.
    if (agents.find(a => a.id === next.provider)?.ready === false) { setSwitchError(null); setSwitchStatus(null); return; }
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
      const res = await fetch(`/engine/direct-chats/${encodeURIComponent(view.id)}/model`, {
        method: "POST",
        headers: keyed({ "content-type": "application/x-www-form-urlencoded", accept: "application/json" }),
        body: body.toString(),
      });
      const data = await res.json().catch(() => ({})) as {
        ok?: boolean;
        said?: string;
        error?: string;
        queued?: boolean;
        queuedSwitch?: { provider: string; providerLabel?: string; modelId: string; effort: string | null } | null;
      };
      if (!res.ok || !data.ok) {
        setSwitchError(data.error ?? "Couldn’t switch models. Try again.");
        return;
      }
      if (data.queued && data.queuedSwitch) {
        setQueuedSwitch({
          provider: data.queuedSwitch.provider,
          providerLabel: data.queuedSwitch.providerLabel ?? agentLabel(agents, data.queuedSwitch.provider),
          modelId: data.queuedSwitch.modelId,
          effort: data.queuedSwitch.effort,
        });
      } else {
        setQueuedSwitch(null);
        setSwitchStatus(data.said ?? "Model updated.");
      }
    } catch {
      setSwitchError("Could not reach the Toolroll console.");
    } finally {
      setSwitching(false);
    }
  }

  return (
    <div data-kit-page="">
      <h1>{view.title || "Direct Chat"}</h1>
      {(() => {
        const contextMeter = formatDirectChatContextMeter(view.usage);
        return <>
          <p className="k-note">
            {view.project} · {view.providerLabel}{view.modelId ? ` · ${view.modelId}` : ""}{view.running ? " · Working" : ""}
            {contextMeter && (
              <span
                data-direct-chat-context-meter=""
                className="tabular-nums"
                title={`Context window: ${contextMeter.contextTokens.toLocaleString("en-US")} of ${contextMeter.contextWindow.toLocaleString("en-US")} tokens (${contextMeter.percent}%)`}
                style={{
                  marginLeft: 8,
                  padding: "1px 7px",
                  borderRadius: 999,
                  fontSize: "0.85em",
                  border: "1px solid var(--tr-border, currentColor)",
                  color: contextMeter.percent >= 80 ? "var(--tr-tint-warning, inherit)" : "inherit",
                }}
              >
                {contextMeter.label}
              </span>
            )}
          </p>
          {view.usage && <details>
            <summary>Token usage{contextMeter ? ` · ${contextMeter.label}` : ""}</summary>
            <dl className="tabular-nums">
              {contextMeter ? (
                <><dt>Context</dt><dd>{contextMeter.percent}% ({contextMeter.contextTokens.toLocaleString("en-US")} / {contextMeter.contextWindow.toLocaleString("en-US")})</dd></>
              ) : view.usage.contextTokens > 0 ? (
                <><dt>Context</dt><dd>{view.usage.contextTokens.toLocaleString("en-US")}</dd></>
              ) : null}
              <dt>Input</dt><dd>{view.usage.inputTokens.toLocaleString("en-US")}</dd>
              <dt>Cached</dt><dd>{view.usage.cacheReadTokens.toLocaleString("en-US")}</dd>
              {view.usage.cacheCreationTokens > 0 && <><dt>Cache writes</dt><dd>{view.usage.cacheCreationTokens.toLocaleString("en-US")}</dd></>}
              <dt>Output</dt><dd>{view.usage.outputTokens.toLocaleString("en-US")}</dd>
              {view.usage.costUsd !== null && <><dt>Estimated cost</dt><dd>${view.usage.costUsd.toFixed(4)}</dd></>}
            </dl>
          </details>}
        </>;
      })()}
      {view.turns.map(t => (
        <div key={t.id}>
          {t.switchedFromProvider !== null && t.switchedFromProvider !== undefined && (
            <p className="k-note" role="separator" data-direct-chat-switch-divider="">
              Switched from {t.switchedFromLabel ?? agentLabel(agents, t.switchedFromProvider)} → {t.providerLabel ?? view.providerLabel}
            </p>
          )}
          <section className="card" data-turn={t.id}>
            <p><b>You</b> · <span className="k-note">{t.statusLabel}</span></p>
            <p className="pre-wrap">{t.userPrompt}</p>
            {t.assistantText.trim() !== "" && (
              <>
                <p><b>{t.providerLabel ?? view.providerLabel}</b></p>
                <p className="pre-wrap"><ReplyDiff text={t.assistantText} paths={paths} /></p>
              </>
            )}
            {t.errorText && <KNotice>{capacityProblem(t.providerLabel ?? view.providerLabel, t.errorText) ?? t.errorText}</KNotice>}
          </section>
        </div>
      ))}
      {view.isLegacy ? (
        <p className="k-note" data-direct-chat-read-only="">Imported from an earlier version: read only. Start a new Direct Chat to go on.</p>
      ) : (
        <section className="card k-form" data-direct-chat-composer="">
          <DirectChatHarnessPicker
            agents={agents}
            models={models}
            provider={selectedProvider}
            modelId={selectedModel}
            effort={selectedEffort}
            disabled={switching}
            onSelect={next => void applyHarnessSwitch(next)}
          />
          {queuedSwitch !== null && (
            queuedSwitch.held ? (
              <div data-direct-chat-queued-switch-held="">
                <KNotice>Switch to {queuedSwitch.providerLabel} held: {queuedSwitch.held}</KNotice>
              </div>
            ) : (
              <p className="k-note" data-direct-chat-queued-switch="">
                Switching to {queuedSwitch.providerLabel} after this turn…
              </p>
            )
          )}
          {switchStatus !== null && queuedSwitch === null && <p className="k-note">{switchStatus}</p>}
          {switchError !== null && <KNotice>{switchError}</KNotice>}
          {view.running ? (
            <>
              <KButton type="button" label={stopping ? "Stopping…" : "Stop"} onClick={() => { void stopTurn(); }} disabled={stopping} />
              {view.queuedFollowUp !== null && view.queuedFollowUp !== undefined && <QueuedFollowUpNote queued={view.queuedFollowUp} />}
            </>
          ) : (
            <PostForm action={`/direct-chats/${encodeURIComponent(view.id)}/reply`} className="k-form" onSubmit={event => {
              if (selectedUnready || switching || switchError !== null) return event.preventDefault();
              try {
                const key = directDraftKey(view.id);
                const saved = JSON.parse(sessionStorage.getItem(key) ?? "null");
                if (saved?.text === new FormData(event.currentTarget).get("prompt")) {
                  sessionStorage.setItem(key, JSON.stringify({ ...saved, submitted: view.requestId }));
                }
              } catch { /* A failed submission still leaves the original draft. */ }
            }}>
              {view.queuedFollowUp !== null && view.queuedFollowUp !== undefined && <QueuedFollowUpNote queued={view.queuedFollowUp} />}
              <input type="hidden" name="request" value={view.requestId} />
              <div className="k-field">
                <label className="k-label" htmlFor="direct-chat-reply">Reply</label>
                <DirectReply key={view.id} view={view} />
              </div>
              <KActs>
                <KButton variant="primary" type="submit" label="Send" disabled={selectedUnready || switching || switchError !== null} />
              </KActs>
            </PostForm>
          )}
        </section>
      )}

      <h2>Changes</h2>
      {view.diff.unread && (
        <p className="k-note" data-direct-chat-diff-unread="">
          Toolroll couldn't read its copy of the project after its last turn{view.diff.changedFiles.length === 0 ? "" : ", so these are the changes it saw before"}.
        </p>
      )}
      {view.diff.changedFiles.length === 0 ? (
        !view.diff.unread && <KNote>No changes in its copy of the project.</KNote>
      ) : (
        <>
          <KNote>{view.diff.changedFiles.length} {view.diff.changedFiles.length === 1 ? "file" : "files"} changed in its own copy of the project, as of its last turn{view.running ? " (it's still working)" : ""}.</KNote>
          <ul>{view.diff.changedFiles.map(f => <li key={f} className="k-mono">{f}</li>)}</ul>
          {view.diff.diffText !== "" && (
            <details>
              <summary>The changes</summary>
              <pre className="k-mono" data-direct-chat-diff="">{view.diff.diffText}{view.diff.truncated ? "\n… (shortened)" : ""}</pre>
            </details>
          )}
        </>
      )}

      <h2>Ship</h2>
      {view.reviewAgain && <p className="k-note" data-direct-chat-review-again="">That Ship review isn't kept after you leave it. Press Review Ship to see it again.</p>}
      {view.ships.length > 0 && (
        <ul>
          {view.ships.map((s, i) => (
            <li key={i}>
              {s.mode === "keep-branch" ? "Saved as branch" : "Shipped"} <span className="k-mono">{s.branch}</span> · {s.state}
              {s.taskId !== null && <> · <a className="k-link" href={`/t/${encodeURIComponent(s.taskId)}`}>Open task</a></>}
              {s.mergeCommand !== null ? (
                <><br />To bring it in: <code className="k-mono" data-direct-chat-merge="">{s.mergeCommand}</code></>
              ) : s.unsafeFolderNote !== null && (
                <><br /><span className="k-note">{s.unsafeFolderNote}</span></>
              )}
            </li>
          ))}
        </ul>
      )}
      {!view.running && view.diff.changedFiles.length > 0 ? (
        <PostForm action={`/direct-chats/${encodeURIComponent(view.id)}/ship-review`}>
          <KButton type="submit" label="Review Ship" />
        </PostForm>
      ) : view.ships.length === 0 && (
        <KNote>{view.running ? "Ship opens when it finishes." : "Nothing to ship yet."}</KNote>
      )}
      <p><a className="k-link" href="/direct-chats">All Direct Chats</a></p>
    </div>
  );
}

export function DirectChatShipView({ view }: { view: BrowserDirectChatShipView }) {
  return (
    <div data-kit-page="">
      <h1>Ship {view.title}</h1>
      <ul>
        <li>{view.mode === "keep-branch" ? "Save the branch" : "Ship from branch"} <span className="k-mono">{view.branch}</span></li>
        <li>{view.changedFiles.length} {view.changedFiles.length === 1 ? "file" : "files"}: {view.changedFiles.slice(0, 20).join(", ")}{view.changedFiles.length > 20 ? "…" : ""}</li>
        <li>{view.checkCommand === null ? "No check command" : <>Check: <span className="k-mono">{view.checkCommand}</span></>}</li>
        <li>{view.mergeSummary}</li>
        {view.autoMergeReason !== null && <li>{view.autoMergeReason}</li>}
      </ul>
      <PostForm action={`/direct-chats/${encodeURIComponent(view.threadId)}/ship`}>
        <input type="hidden" name="mode" value={view.mode} />
        <input type="hidden" name="termsDigest" value={view.termsDigest} />
        <input type="hidden" name="title" value={view.title} />
        <input type="hidden" name="goal" value={view.goal} />
        {!view.localOwner && (
          <ReauthProof kind="step-up" field="password">
            <label>Password<input type="password" name="password" autoComplete="current-password" required /></label>
          </ReauthProof>
        )}
        <KActs>
          <KButton variant="primary" type="submit" label={view.mode === "keep-branch" ? "Save the branch" : "Ship it"} />
          <KLinkButton variant="ghost" href={`/direct-chats/${encodeURIComponent(view.threadId)}`} label="Cancel" />
        </KActs>
      </PostForm>
    </div>
  );
}

/**
 * Messages typed while the agent worked: what they say, and when they go out — after this turn, or (held: the agent
 * stopped or failed first) ahead of the next message, so nobody types them again.
 */
function QueuedFollowUpNote({ queued }: { queued: { prompt: string; held?: string | null } }) {
  const held = queued.held !== null && queued.held !== undefined && queued.held !== "";
  return (
    <div className="mb-3 flex flex-col gap-1" data-direct-chat-queued-followup="" data-held={held ? "" : undefined}>
      <p className="k-note">{held ? queued.held : "Sends when the agent finishes:"}</p>
      <p className="whitespace-pre-wrap break-words border-l-2 border-border pl-3 text-muted-foreground">{queued.prompt}</p>
    </div>
  );
}
