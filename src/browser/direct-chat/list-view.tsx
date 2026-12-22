/**
 * New Direct Chat & recent chats list (/direct-chats):
 * - Composer first (message, project, agent/model/effort, primary Start button)
 * - Recent chats as plain hairline-separated rows below
 * Preserves every data-direct-chat-* attribute, project-scoped model refresh, retry without losing draft, and phone layout.
 */
import { useContext, useEffect, useLayoutEffect, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import type { AgentsRead, DirectChatsList as DirectChatsListApi } from "../../contracts/engine-api.js";
import { keyed } from "../mutation-key.js";
import { returnSends } from "../return-sends.js";
import { FormToken, cn } from "../ui/index.js";
import { KButton, KNotice, RowStatusGlyph } from "../ui/kit/index.js";
import { composerSync, composerWatch, installKitBehavior } from "../ui/kit/behavior.js";
import type { BrowserDirectChatsListView, BrowserSessionViewState } from "../views/extra-types.js";
import { AgentFace } from "./agent-face.js";
import { DirectChatHarnessPicker, DirectChatProviderFix } from "./harness-picker.js";
import { agentLabel, chatAgentsOf } from "./helpers.js";

export function DirectChatsList({ view }: { view: BrowserDirectChatsListView }) {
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
  const [threads, setThreads] = useState(view.threads);

  useEffect(() => { setThreads(view.threads); }, [view.threads]);

  const formRef = useRef<HTMLFormElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const sizedRef = useRef(false);
  const providerRef = useRef(provider);
  providerRef.current = provider;

  useEffect(() => { installKitBehavior(); }, []);

  useLayoutEffect(() => {
    const node = textareaRef.current;
    if (!node) return;
    if (sizedRef.current) composerSync(node);
    else composerWatch(node);
    sizedRef.current = true;
  }, [prompt]);

  useEffect(() => {
    const request = new AbortController();
    const query = new URLSearchParams({ project });
    setPickerProject(null);
    void Promise.all([
      fetch(`/engine/direct-chats?${query}`, { signal: request.signal }),
      fetch(`/engine/agents?${query}`, { signal: request.signal }),
    ]).then(async ([catalog, agentsRes]) => {
      if (!catalog.ok || !agentsRes.ok) throw new Error();
      const list = await catalog.json() as DirectChatsListApi;
      const read = await agentsRes.json() as AgentsRead;
      if (request.signal.aborted) return;
      const active = providerRef.current;
      setModels(list.models);
      setInventory(read.agents.flatMap(one => one.chat?.supported ? [{ id: one.id, label: view.agents?.find(agent => agent.id === one.id)?.label ?? one.name, ...one.chat }] : []));
      setModelId(current => list.models.some(m => m.provider === active && m.id === current) ? current : list.models.find(m => m.provider === active)?.id ?? "");
      if (Array.isArray(list.threads) && list.threads.length > 0) {
        const byId = new Map(list.threads.map(item => [item.id, item] as const));
        setThreads(prev => prev.map(row => {
          const reloaded = byId.get(row.id);
          if (!reloaded) return row;
          const nextSv = "sessionView" in reloaded ? (reloaded.sessionView as BrowserSessionViewState | null | undefined) ?? null : row.sessionView;
          return {
            ...row,
            running: reloaded.running,
            changedFilesCount: reloaded.changedFilesCount,
            ...(nextSv !== undefined ? { sessionView: nextSv } : {}),
          };
        }));
      }
      setPickerProject(project);
      setError(null);
    }).catch(() => {
      if (!request.signal.aborted) setError("Couldn’t load this project’s agents. Check your connection.");
    });
    return () => request.abort();
  }, [project, pickerVersion]);

  const chosenUnready = agents.find(a => a.id === provider)?.ready === false || pickerProject !== project;
  const pickerFailed = pickerProject !== project && error !== null;

  async function startChat(e: FormEvent) {
    e.preventDefault();
    if (pickerFailed) {
      setError(null);
      setPickerVersion(version => version + 1);
      return;
    }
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

  function onPromptKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing && (returnSends() || event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      if (!busy && (!chosenUnready || pickerFailed) && (prompt.trim() !== "" || pickerFailed)) {
        formRef.current?.requestSubmit();
      }
    }
  }

  return (
    <div className="dc-list-page" data-kit-page="">
      <header className="dc-list-header k-same">
        <h1>Direct Chats</h1>
      </header>
      {view.problem !== null ? (
        <>
          <KNotice>{view.problem}</KNotice>
          <p><a className="k-link" href="/direct-chats">All Direct Chats</a></p>
        </>
      ) : (
        <>
          {projects.length > 0 && (
            <form ref={formRef} className="dc-new-form" onSubmit={e => void startChat(e)} data-direct-chat-new-composer="">
              <div className={cn("k-composer dc-new-composer", prompt.trim() !== "" && "has-text")}>
                <label className="k-sr" htmlFor="dc-new-prompt">Message</label>
                <textarea
                  ref={textareaRef}
                  id="dc-new-prompt"
                  className="k-composer-ta dc-composer-ta"
                  rows={2}
                  data-min="2"
                  data-max="8"
                  value={prompt}
                  onChange={e => setPrompt(e.target.value)}
                  onKeyDown={onPromptKeyDown}
                  required
                  maxLength={20000}
                  disabled={busy}
                  placeholder="Ask about the project or describe a change…"
                />
                <div className="k-composer-bar dc-new-bar">
                  <span className="dc-project-pill">
                    <select
                      id="dc-new-project"
                      className="dc-picker-select dc-picker-select--project"
                      aria-label="Project"
                      value={project}
                      onChange={e => setProject(e.target.value)}
                      disabled={busy}
                    >
                      {projects.map(p => <option key={p.path} value={p.path}>{p.name}</option>)}
                    </select>
                  </span>
                  <DirectChatHarnessPicker
                    agents={agents}
                    models={models}
                    provider={provider}
                    modelId={modelId}
                    effort={effort}
                    disabled={busy}
                    onSelect={next => { setProvider(next.provider); setModelId(next.modelId); setEffort(next.effort); }}
                  />
                  <span className="k-grow" />
                  <KButton
                    variant="primary"
                    sm
                    type="submit"
                    className="dc-start-btn"
                    formNoValidate={pickerFailed}
                    label={pickerFailed ? "Retry agents" : busy ? "Starting…" : `Start with ${agentLabel(agents, provider)}`}
                    disabled={busy || (!pickerFailed && chosenUnready)}
                  />
                </div>
              </div>
              <DirectChatProviderFix agents={agents} provider={provider} />
              {error !== null && <KNotice>{error}</KNotice>}
            </form>
          )}

          <section className="dc-recent" aria-label="Recent Direct Chats">
            {threads.length === 0 ? (
              <p className="k-note">No Direct Chats yet. Start one above or ask the lead in Chat.</p>
            ) : (
              <>
                <h2 className="dc-recent-heading">Recent</h2>
                <ul className="dc-recent-list" data-direct-chats="">
                  {threads.map(t => {
                    const pendingPrompt = t.sessionView?.pendingPrompt ?? null;
                    const statusWord = pendingPrompt !== null ? "Needs you" : t.running ? "Working" : t.statusLabel;
                    return (
                      <li
                        key={t.id}
                        className={cn("dc-recent-row", pendingPrompt !== null && "dc-recent-row--needs")}
                        data-direct-chat={t.id}
                        {...(pendingPrompt !== null ? { "data-direct-chat-needs-you": pendingPrompt.kind } : {})}
                      >
                        <a className="dc-recent-link" href={`/direct-chats/${encodeURIComponent(t.id)}`}>
                          <AgentFace provider={t.provider} />
                          <span className="dc-recent-main">
                            <span className="dc-recent-title">{t.title || "Direct Chat"}</span>
                            <span className="dc-recent-meta">
                              <span>{t.project}</span>
                              <span aria-hidden="true">·</span>
                              <span>{t.providerLabel ?? agentLabel(agents, t.provider)}</span>
                              {statusWord !== null && (
                                <>
                                  <span aria-hidden="true">·</span>
                                  <span className="dc-recent-status">
                                    {pendingPrompt !== null
                                      ? <RowStatusGlyph tone="" state="needs" small />
                                      : <RowStatusGlyph tone="" word={statusWord} small />}
                                    {statusWord}
                                  </span>
                                </>
                              )}
                              {t.changedFilesCount > 0 && (
                                <>
                                  <span aria-hidden="true">·</span>
                                  <span>{t.changedFilesCount} {t.changedFilesCount === 1 ? "file" : "files"} changed</span>
                                </>
                              )}
                            </span>
                          </span>
                        </a>
                      </li>
                    );
                  })}
                </ul>
              </>
            )}
          </section>
        </>
      )}
    </div>
  );
}
