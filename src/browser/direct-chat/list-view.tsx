/**
 * New Direct Chat & recent chats list (/direct-chats):
 * - Composer first (message, project, agent/model/effort, primary Start button)
 * - Recent chats as plain hairline-separated rows below
 * Preserves every data-direct-chat-* attribute, project-scoped model refresh, retry without losing draft, and phone layout.
 */
import { useContext, useEffect, useLayoutEffect, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import { NAME_WORDS, secretCommand } from "../../secret-shapes.js";
import type { AgentsRead, DirectChatDetail, DirectChatsList as DirectChatsListApi } from "../../contracts/engine-api.js";
import { keepText, mayHoldSecret } from "../kept-text.js";
import { returnSends } from "../return-sends.js";
import { FormToken, PostForm, cn } from "../ui/index.js";
import { KButton, KNotice, KTextarea, RowStatusGlyph } from "../ui/kit/index.js";
import { composerSync, composerWatch, installKitBehavior } from "../ui/kit/behavior.js";
import type { BrowserDirectChatsListView, BrowserSessionViewState } from "../views/extra-types.js";
import { AgentFace } from "./agent-face.js";
import { DirectChatHarnessPicker, DirectChatProviderFix } from "./harness-picker.js";
import { agentLabel, chatAgentsOf, directDraftKey, makeHex32RequestId } from "./helpers.js";
import { SecretCard, type Card } from "./secret-card.js";
import { CARD_LATE, cutSecret, PastedSecret, postChat, type Pasted } from "./secret-entry.js";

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
  const [pasted, setPasted] = useState<Pasted | null>(null);
  const [opened, setOpened] = useState<{ thread: string; turn: string; card: Card; value: string } | null>(null);
  const begun = useRef<{ thread: string | null; request: string; placed: string[]; card?: { turn: string; name: string; value: string; rest: string } | undefined }>({ thread: null, request: view.requestId ?? "", placed: [] });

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
    const secret = secretCommand(prompt);
    // Whatever followed the name may be the value. It goes before anything is sent.
    const text = secret ? secret.name ? "/secret " + secret.name : "/secret" : prompt.trim();
    if (secret) edit(text);
    if (secret?.long) return setError(NAME_WORDS);
    const started = await sendFirst(text);
    if (started) openChat(started.threadId);
  }

  const openChat = (thread: string) => { window.location.href = `/direct-chats/${encodeURIComponent(thread)}`; };
  /** Starts the chat, or writes to the one a first key already began. */
  async function sendFirst(text: string, sendAnyway?: string) {
    setBusy(true);
    setError(null);
    const { thread, request } = begun.current;
    const data = await postChat(thread ? `/${thread}/messages` : "", { csrf, request, prompt: text, askSecrets: "1", ...(sendAnyway ? { sendAnyway } : {}),
      ...(thread ? { queueIfRunning: "1" } : { project, provider, model: modelId, effort }) });
    setBusy(false);
    if (data.ok) return { threadId: thread ?? data.threadId, turnId: data.turnId };
    if (data.pastedSecret) setPasted({ ...data.pastedSecret, words: data.error });
    else setError(data.error);
    return null;
  }
  /** The chat begins with the card, answered here, so the key never has to travel to another page. The message stays in
   * the composer until the card is on screen. Asked again before that, it looks for the same card. */
  async function savePasted() {
    if (!pasted) return;
    if (!begun.current.card) {
      const { name, value, rest } = cutSecret(prompt.trim(), pasted, begun.current.placed);
      if (!name) return edit(rest);
      const started = await sendFirst("/secret " + name);
      if (!started) return;
      begun.current = { ...begun.current, thread: started.threadId, request: makeHex32RequestId(), ...(started.turnId ? { card: { turn: started.turnId, name, value, rest: rest.trim() } } : {}) };
    }
    const { thread, card: waiting } = begun.current;
    setBusy(true);
    setError(null);
    const card = thread && waiting && await readCard(thread, waiting.turn);
    setBusy(false);
    if (!card) return setError(CARD_LATE);
    begun.current.placed.push(waiting.name);
    edit(waiting.rest);
    setOpened({ thread, turn: waiting.turn, card, value: waiting.value });
  }
  async function readCard(thread: string, turn: string) {
    try {
      const res = await fetch(`/engine/direct-chats/${thread}?inline=1`, { credentials: "same-origin", cache: "no-store" });
      const read = res.ok ? await res.json() as DirectChatDetail : null;
      return read?.turns.find(one => one.id === turn)?.secretCard;
    } catch { return undefined; }
  }
  /** The first card is answered. The rest waits in the chat, unless this tab can't keep it or it holds another key: then it is sent from here. */
  async function leave(thread: string) {
    let kept = prompt === "";
    try { kept ||= keepText(directDraftKey(thread), { text: prompt }); } catch { /* This tab keeps no drafts. */ }
    if (kept) return openChat(thread);
    setOpened(null);
    if (mayHoldSecret(prompt)) await sendFirst(prompt);
    else setError("This browser can’t keep the rest of your message for the chat. Send it from here.");
  }
  function edit(text: string) {
    setPrompt(text);
    setPasted(null);
    begun.current.card = undefined;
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
          {view.unsent && <PostForm action={`/direct-chats/${view.unsent.thread}/reply`} className="dc-unsent">
            <input type="hidden" name="request" value={view.unsent.request} />
            <label className="k-sr" htmlFor="dc-unsent">Message</label>
            <KTextarea id="dc-unsent" name="prompt" rows={6} required maxLength={20000} defaultValue={view.unsent.text} />
            <span className="dc-pasted-choices">
              <KButton type="submit" variant="ghost" label="Send anyway" name="sendAnyway" value={view.unsent.sendAnyway} />
              <KButton type="submit" variant="primary" label="Send" />
            </span>
          </PostForm>}
          <p>{view.unsent ? <a className="k-link" href={`/direct-chats/${view.unsent.thread}`}>Open chat</a> : <a className="k-link" href="/direct-chats">All Direct Chats</a>}</p>
        </>
      ) : (
        <>
          {opened && <div className="dc">
            <SecretCard inline card={opened.card} thread={opened.thread} turn={opened.turn} typed={opened.value} refresh={answered => void (answered ? leave(opened.thread)
              : readCard(opened.thread, opened.turn).then(card => card?.result ? leave(opened.thread) : card && setOpened({ ...opened, card, value: "" })))} />
          </div>}
          {projects.length > 0 && !opened && (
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
                  onChange={e => edit(e.target.value)}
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
              {pasted && <PastedSecret found={pasted} busy={busy} save={() => void savePasted()} back={() => { setPasted(null); textareaRef.current?.focus(); }}
                send={() => void sendFirst(prompt.trim(), pasted.sendAnyway).then(started => { if (started) openChat(started.threadId); })} />}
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
