import { DirectChatDetail } from "../direct-chat/detail-view.js";
import { DirectChatsList } from "../direct-chat/list-view.js";
import { useTurnEscape } from "../turn-escape.js";
import { patchIndex, ReplyDiff } from "../reply-diff.js";
import { useMemo, useContext, useEffect, useRef, useState, type ReactElement } from "react";
import { keyed } from "../mutation-key.js";
import { KActs, KButton, KLinkButton } from "../ui/kit/index.js";
import { FormToken, PostForm, ReauthProof, StepUpField } from "../ui/index.js";
import type {
  BrowserCodeNoticeView, BrowserCodeShippingView, BrowserCodeThreadView,
  BrowserDirectChatDetailView, BrowserDirectChatShipView, BrowserDirectChatsListView,
} from "./extra-types.js";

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

export function DirectChatsListView({ view }: { view: BrowserDirectChatsListView }) {
  return <DirectChatsList view={view} />;
}

export function DirectChatDetailView({ view }: { view: BrowserDirectChatDetailView }) {
  return <DirectChatDetail view={view} />;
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
