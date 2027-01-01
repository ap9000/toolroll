import { ConsultationCards } from "./lazy-consultations.js";
import { avatarAccessories, avatarColors, avatarShapes, type LeadPin, type LeadProfile, type TeamLead } from "../team-contract.js";
import { pinHref, refreshLeadPins, useLeadPins } from "./lead-pins.js";
import { AgentFace } from "./ui/agent-face.js";
import { KIcon, KOverlay } from "./ui/kit/index.js";
import { chatFiles } from "./composer-pickers.js";
import { ComposerPickerMenu } from "./composer-picker-menu.js";
import { useMarkdownComposer } from "./use-markdown-composer.js";
import { returnSends } from "./return-sends.js";
import { useTurnEscape } from "./turn-escape.js";
import { useCallback, useEffect, useRef, useState } from 'react';
import { roomName, useLiveRoom } from './live.js';
import type { FormEvent, ReactNode } from 'react';
import type { TeamMessage, TeamOperation, TeamProposal, TeamResponse, TeamRole, TeamSnapshot } from '../team-contract.js';
import { Button } from './ui/button.js';
import { Badge } from './ui/badge.js';
import { Input, Label, Textarea } from './ui/form-controls.js';
import { Alert, Disclosure } from './ui/index.js';
import { ActionCards, CHAT_COMMANDS, WorkflowReviews } from './chat-cards.js';
import { leaveFor } from './first-run.js';
import { keyed } from './mutation-key.js';
import { searchOf, useBrowserState, usePagePath } from "./render-env.js";

import { keepText, keptText } from "./kept-text.js";
import { recordEdit, restoreHistory, undoKey, type TextDraft } from "./draft-history.js";
import { mergeThreadItems, ThreadView, type ReadMark, type ThreadItem, type ThreadMessage } from "./thread-view.js";
const roleLabel: Record<TeamRole, string> = { viewer: 'Can view', contributor: 'Can send', manager: 'Can manage' };

type Draft = TextDraft & { requestId: string; uncertain: boolean };
const fresh = (): Draft => ({ text: '', requestId: crypto.randomUUID(), uncertain: false });
function restore(key: string): Draft {
  try {
    const row = keptText(key);
    if (row && typeof row === 'object' && typeof (row as Draft).text === 'string' && typeof (row as Draft).requestId === 'string') return { ...(row as Draft), undo: [], redo: [], ...restoreHistory(row as Draft, 2000) };
  } catch { /* Private browsing can disable storage; keep the mounted draft. */ }
  return fresh();
}
export function teamMessageStatus(message: TeamMessage): string | null {
  return ({ queued: 'Queued', running: 'Working', failed: 'Could not finish', cancelled: 'Stopped', uncertain: 'Delivery unconfirmed', answered: null })[message.status];
}
/** Only existing relative task/result paths become links. Model text never becomes HTML. */
function messageText(text: string, conversationId?: string): ReactNode[] {
  return text.split(/(\/(?:t\/[^\s<>"')]+|r\/\d+(?:\?[^\s<>"')]+)?|chat\?task=[^\s<>"')]+))/g).map((part, index) => {
    if (!/^\/(?:t\/|r\/|chat\?task=)/.test(part)) return part;
    const clean = part.replace(/[.,;!]+$/, '');
    const href = conversationId && clean.startsWith('/chat?') ? clean + '&conversation=' + encodeURIComponent(conversationId) : clean;
    return <span key={index}><a href={href}>{href.startsWith('/r/') || href.includes('result=') ? 'Open result' : 'Open task'}</a>{part.slice(clean.length)}</span>;
  });
}
function Projects({ projects }: { projects: string[] }) {
  return <fieldset className="so-team-projects"><legend>Projects</legend>{projects.length === 0 ? <p>Add a project before creating a lead.</p> : projects.map(project => <label key={project}><input type="checkbox" name="projects" value={project} defaultChecked={projects.length === 1} /><span title={project}>{project.split('/').pop() || project}</span></label>)}</fieldset>;
}

function TeamProposals({ proposals, csrf, onChanged, readOnly }: { proposals: TeamProposal[]; csrf: string; onChanged: () => void; readOnly: boolean }) {
  if (!proposals.length) return null;
  return <div className="so-team-proposals">{proposals.map(proposal => proposal.card
    ? <ActionCards key={proposal.id} cards={[proposal.card]} csrf={csrf} onChanged={onChanged} readOnly={readOnly} />
    // Older snapshots still have a route to their saved proposal, without inventing controls or outcomes.
    : <article key={proposal.id}><strong>{proposal.title}</strong><Badge>{proposal.state === 'pending' ? 'Proposed' : proposal.state}</Badge><a href={proposal.href}>{proposal.state === 'pending' ? 'Review action' : 'Open outcome'}</a></article>)}</div>;
}

function profileFields(form: FormData) {
  return { domain_summary: form.get("domain_summary"), avatar_shape: form.get("avatar_shape"),
    avatar_color: form.get("avatar_color"), avatar_accessory: form.get("avatar_accessory") };
}

function Appearance({ lead }: { lead?: TeamLead }) {
  const [profile, setProfile] = useState<Partial<LeadProfile>>(lead ?? {});
  const field = (name: "avatar_shape" | "avatar_color" | "avatar_accessory", label: string, choices: readonly string[]) =>
    <label className="grid min-w-0 gap-1">{label}
      <select name={name} value={profile[name] ?? choices[0]}
        onChange={event => setProfile({ ...profile, [name]: event.target.value })}>
        {choices.map(id => <option key={id} value={id}>{id[0]!.toUpperCase() + id.slice(1)}</option>)}
      </select>
    </label>;
  return <>
    <label>Focus<Input name="domain_summary" maxLength={160} defaultValue={lead?.domain_summary ?? ""} placeholder="For example, design and accessibility" /></label>
    <Disclosure summary="Appearance">
      <div className="grid gap-3 py-2">
        <AgentFace shape={profile.avatar_shape} color={profile.avatar_color} accessory={profile.avatar_accessory} status="fine" badge={false} size={72} />
        {field("avatar_shape", "Shape", avatarShapes)}
        {field("avatar_color", "Color", avatarColors)}
        {field("avatar_accessory", "Accessory", avatarAccessories)}
      </div>
    </Disclosure>
  </>;
}

function LeadPicker({ snapshot, selected, csrf, trigger, close, create }: {
  snapshot: TeamSnapshot; selected: string; csrf: string; trigger: HTMLElement; close: () => void;
  create: (() => void) | undefined;
}) {
  const { pins, error, saving, reload, pin, move } = useLeadPins(csrf);
  const unpinned = snapshot.leads.filter(lead => !pins?.some(row => row.leadId === lead.id));
  function row(item: LeadPin, index: number) {
    const pinned = index >= 0;
    const name = item.name;
    return <div key={item.leadId} className="my-1 flex items-center gap-1">
      <a className="so-nav flex-1" style={{ minHeight: 44, paddingBlock: 6 }} href={pinHref(item)}
        aria-current={item.leadId === selected ? "page" : undefined}>
        <AgentFace shape={item.avatar_shape} color={item.avatar_color} accessory={item.avatar_accessory}
          size={28} status={item.status === "paused" ? "waiting" : "unknown"} />
        <span className="min-w-0" style={{ overflowWrap: "anywhere" }}>{name}
          {item.status === "paused" && " · Paused"}
          {item.domain_summary && <small className="block font-normal">{item.domain_summary}</small>}
        </span>
      </a>
      {pinned && pins && pins.length > 1 && <>
        <Button size="icon" variant="ghost" aria-label={"Move " + name + " up"} disabled={saving || !index}
          onClick={() => move(index, -1)}><KIcon name="chevron" className="rotate-180" /></Button>
        <Button size="icon" variant="ghost" aria-label={"Move " + name + " down"} disabled={saving || index === pins.length - 1}
          onClick={() => move(index, 1)}><KIcon name="chevron" /></Button>
      </>}
      {pins && <Button variant="ghost" disabled={saving} aria-label={(pinned ? "Unpin " : "Pin ") + name}
        onClick={() => void pin(item.leadId, !pinned)}>{pinned ? "Unpin" : "Pin"}</Button>}
    </div>;
  }
  return <KOverlay kind="popover" title="Leads" trigger={trigger} onClose={close}>
    <div className="min-w-0 overflow-y-auto" style={{ maxHeight: "min(60dvh, 520px)" }}>
      {error && <Alert tone="error">{error} {!pins && <Button variant="ghost" onClick={() => void reload()}>Retry</Button>}</Alert>}
      {pins && pins.length > 0 && <><p className="so-rail-h">Pinned</p>{pins.map(row)}
        {unpinned.length > 0 && <p className="so-rail-h">Other Leads</p>}</>}
      {unpinned.map(lead => row({ ...lead, leadId: lead.id }, -1))}
      {create && <Button className="mt-2 min-h-11" variant="secondary" onClick={create}>New lead</Button>}
    </div>
  </KOverlay>;
}

type TeamChatProps = { canConfigure?: boolean; initial: TeamSnapshot; user: string; csrf: string; onSnapshot?: (snapshot: TeamSnapshot) => void };
export function TeamChat(props: TeamChatProps) {
  // A same-page switch must restore the destination draft, including its own send and undo history.
  const path = usePagePath();
  const room = props.initial.selected?.id ?? searchOf(path).get("lead");
  return <TeamRoom key={JSON.stringify([props.user, room])} {...props} />;
}

function TeamRoom({ initial, user, csrf, onSnapshot, canConfigure }: TeamChatProps) {
  const [snapshot, setSnapshot] = useState(initial);
  const conversation = snapshot.selected;
  const key = `standing-orders:team-draft:${user}:${conversation?.id ?? 'new'}`;
  const [draft, setDraft] = useBrowserState<Draft>(unsaved, () => restore(key));
  const [problem, setProblem] = useState('');
  const [disconnected, setDisconnected] = useState(false);
  const [busy, setBusy] = useState(false);
  const [revoked, setRevoked] = useState(false);
  const [editing, setEditing] = useState<number | null>(null);
  const [storageProblem, setStorageProblem] = useState(false);
  const [checkedMissing, setCheckedMissing] = useState(false);
  // New lead: the form opens under the toolbar, where the leads are listed.
  const [addingLead, setAddingLead] = useState(false);
  const [picker, setPicker] = useState<HTMLElement | null>(null);
  const state = useRef({ snapshot, draft }); state.current = { snapshot, draft };
  const busyRef = useRef(false);
  const end = useRef<HTMLDivElement>(null);
  const lead = snapshot.leads.find(row => row.id === conversation?.leadId);
  const requestedLead = searchOf(usePagePath()).get('lead');
  const selectedLead = lead?.id ?? snapshot.leads.find(row => row.id === requestedLead)?.id ?? snapshot.leads[0]?.id ?? '';
  const [newLead, setNewLead] = useState(selectedLead);
  const active = snapshot.leads.find(row => row.id === selectedLead);
  const currentLead = snapshot.leads.find(row => row.id === newLead);
  useEffect(() => { if (!snapshot.leads.some(row => row.id === newLead)) setNewLead(selectedLead); }, [snapshot.leads, newLead, selectedLead]);
  const storeDraft = useCallback((next: Draft) => {
    setDraft(next); setCheckedMissing(false);
    try { setStorageProblem(!keepText(key, next)); } catch { setStorageProblem(true); }
  }, [key]);
  const accept = useCallback((next: TeamSnapshot) => {
    setSnapshot(next); onSnapshot?.(next);
    const pending = state.current.draft;
    if (pending.text && next.messages.some(message => message.author === user && message.requestId === pending.requestId)) storeDraft(fresh());
  }, [storeDraft, user, onSnapshot]);
  const refresh = useCallback(async () => {
    const query = conversation ? "?conversation=" + encodeURIComponent(conversation.id) :
      requestedLead ? "?lead=" + encodeURIComponent(requestedLead) : "";
    const response = await fetch("/api/team" + query, { credentials: "same-origin", cache: "no-store" });
    const value = await response.json() as TeamResponse;
    if (response.status === 401 || response.status === 403) { refreshLeadPins(); setRevoked(true); setProblem(value.message); return; }
    if (!value.ok || !value.snapshot) throw new Error(value.message || 'Updates are unavailable.');
    accept(value.snapshot); setDisconnected(false);
  }, [conversation?.id, requestedLead, accept]);
  // The conversation's room says when it changed; the read itself goes through /api/team.
  useLiveRoom(revoked ? null : roomName('team', null, { conversation: conversation?.id }), event => {
    if (event === 'change' || event === 'reload') void refresh().catch(() => setDisconnected(true));
    else if (event === 'gone') { refreshLeadPins(); setRevoked(true); setProblem('Your access changed. Reopen Chat or sign in again.'); }
    else if (event === 'lost') setDisconnected(true);
  });
  useEffect(() => { end.current?.scrollIntoView({ block: 'nearest' }); }, [snapshot.messages.length]);
  const lastMessage = snapshot.messages.at(-1)?.id;
  useEffect(() => {
    if (!conversation || !lastMessage || revoked || document.hidden) return;
    // Personal reading does not wake a model or invalidate the shared stream.
    void fetch('/api/team', { method: 'POST', credentials: 'same-origin', headers: keyed({ 'content-type': 'application/json', 'x-csrf-token': csrf }), body: JSON.stringify({ operation: 'read', args: { conversationId: conversation.id, messageId: lastMessage } }) }).catch(() => undefined);
  }, [conversation?.id, lastMessage, revoked, csrf]);
  async function execute(operation: TeamOperation, args: Record<string, unknown>): Promise<TeamResponse | null> {
    if (busyRef.current || revoked) return null;
    busyRef.current = true; setBusy(true); setProblem('');
    try {
      const response = await fetch('/api/team', { method: 'POST', credentials: 'same-origin', headers: keyed({ 'content-type': 'application/json', 'x-csrf-token': csrf }), body: JSON.stringify({ operation, args }) });
      const value = await response.json() as TeamResponse;
      // Profile writes return the Lead’s newest room. Keep this draft in the room where it started.
      if (value.snapshot && operation === "update-lead") {
        accept({ ...state.current.snapshot, leads: value.snapshot.leads });
        refreshLeadPins();
        if (conversation) void refresh().catch(() => setDisconnected(true));
      } else if (value.snapshot && operation !== "create-lead" && operation !== "create-conversation") accept(value.snapshot);
      if (!value.ok) { setProblem(value.message); if (value.code === 'delivery-unconfirmed' && operation === 'send') storeDraft({ ...state.current.draft, uncertain: true }); return null; }
      return value;
    } catch {
      if (operation === 'send') storeDraft({ ...state.current.draft, uncertain: true });
      setProblem('The response was not confirmed. Check saved messages before sending again.');
      return null;
    } finally { busyRef.current = false; setBusy(false); }
  }
  // Chat v2: the thread window's other items (asides, the lead's pin, decisions) and where this person has read to; the
  // snapshot's messages are the rows this page draws itself.
  const [extras, setExtras] = useState<ThreadItem[]>([]);
  const [readMark, setReadMark] = useState<ReadMark>(null);
  const threadKey = conversation ? `team:${conversation.id}` : null;
  useEffect(() => {
    if (threadKey === null || revoked) return;
    let gone = false;
    void fetch(`/engine/chat/thread/${encodeURIComponent(threadKey)}?limit=20`, { credentials: 'same-origin', headers: { accept: 'application/json' } })
      .then(async response => response.ok ? await response.json() as { items: ThreadItem[]; readMark: ReadMark } : null)
      .then(window => { if (gone || window === null) return; setExtras(window.items.filter(one => one.kind !== 'message')); setReadMark(window.readMark); })
      .catch(() => undefined);
    return () => { gone = true; };
  }, [threadKey, snapshot.messages.length, revoked]);
  const leadName = snapshot.leads.find(one => one.id === conversation?.leadId)?.name ?? 'Lead';
  const threadItems = mergeThreadItems(snapshot.messages.map((message): ThreadMessage => ({
    kind: 'message', key: `lm:${message.id}`, text: message.text, at: message.createdAt, origin: 'toolroll', ...(message.status === 'queued' ? { pending: true as const } : {}),
    sender: message.role === 'assistant' ? { kind: 'lead', leadId: conversation?.leadId ?? null, name: leadName } : { kind: 'person', name: message.author },
    blocks: [{ kind: 'paragraph', lines: [[{ kind: 'text', text: message.text }]] }], cards: [], attachments: [],
  })), extras);
  const newest = threadItems.at(-1);
  useEffect(() => {
    if (threadKey === null || revoked || newest === undefined || readMark?.key === newest.key || document.hidden) return;
    const timer = window.setTimeout(() => {
      void fetch(`/engine/chat/thread/${encodeURIComponent(threadKey)}/read`, { method: 'POST', credentials: 'same-origin', headers: keyed({ 'content-type': 'application/json', 'x-csrf-token': csrf, accept: 'application/json' }), body: JSON.stringify({ key: newest.key, at: newest.at }) })
        .then(() => setReadMark({ key: newest.key, at: newest.at })).catch(() => undefined);
    }, 1_500);
    return () => window.clearTimeout(timer);
  }, [threadKey, revoked, newest?.key, newest?.at, readMark?.key, csrf]);
  const byId = new Map(snapshot.messages.map(message => [message.id, message] as const));
  const running = snapshot.messages.find(message => message.status === 'running');
  const latest = snapshot.messages.at(-1);
  const expression = active?.status === "paused" ? "waiting" : running ? "working" :
    latest?.status === "failed" || latest?.status === "uncertain" ? "stuck" :
    latest?.status === "queued" ? "waiting" : latest?.status === "answered" ? "fine" : "unknown";
  const stopTurn = () => { if (conversation && running) void execute('stop', { conversationId: conversation.id, messageId: running.id }); };
  useTurnEscape(Boolean(conversation && running && !busy && !revoked && snapshot.canSend), stopTurn);
  const box = useRef<HTMLTextAreaElement>(null);
  const markdown = useMarkdownComposer(box, draft.text,
    text => storeDraft({ ...recordEdit(draft, text), requestId: draft.uncertain ? crypto.randomUUID() : draft.requestId, uncertain: false }),
    event => undoKey(event, draft, next => storeDraft({ ...draft, ...next })), returnSends,
    () => box.current?.form?.requestSubmit(), {
      csrf, commands: CHAT_COMMANDS.lead!, references: () => ({
        tasks: (snapshot.tasks?.items ?? []).map(row => ({ id: row.activeTaskId, title: row.title })),
        files: chatFiles(snapshot.messages),
      }),
    });
  const [expanded, setExpanded] = useState(false);
  async function send(event: FormEvent) {
    event.preventDefault();
    if (!conversation || !snapshot.canSend || !snapshot.chatAuthorization?.enabled || !draft.text.trim() || draft.uncertain) return;
    const sent = await execute('send', { conversationId: conversation.id, text: draft.text, requestId: draft.requestId });
    if (sent) storeDraft(fresh());
  }
  async function create(event: FormEvent<HTMLFormElement>, kind: 'create-lead' | 'create-conversation') {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const projects = form.getAll('projects');
    if (!projects.length) { setProblem('Choose at least one project.'); return; }
    const result = await execute(kind, kind === 'create-lead' ? { ...profileFields(form), name: form.get('name'), instructions: form.get('instructions') ?? '', projects } : { leadId: newLead, title: form.get('title'), visibility: form.get('visibility'), projects });
    const resultId = result?.result && typeof result.result === 'object' ? result.result as Record<string, unknown> : {};
    if (result?.ok && kind === 'create-lead' && typeof resultId.leadId === 'string') leaveFor('/chat?lead=' + encodeURIComponent(resultId.leadId));
    else if (result?.snapshot?.selected) leaveFor('/chat?conversation=' + encodeURIComponent(result.snapshot.selected.id));
    else if (result?.ok) await refresh();
  }
  const createConversation = <form className="so-team-form" onSubmit={event => { void create(event, 'create-conversation'); }}>
    {snapshot.leads.length > 1 && <label>Lead<select name="leadId" value={newLead} onChange={event => setNewLead(event.target.value)}>{snapshot.leads.map(row => <option key={row.id} value={row.id}>{row.name}</option>)}</select></label>}
    <label>Thread title<Input name="title" required maxLength={160} placeholder="What are we working on?" /></label>
    <label>Audience<select name="visibility" defaultValue="team"><option value="team">Shared — invited people</option><option value="private">Private — only you</option></select></label>
    <Projects key={newLead} projects={currentLead?.projects ?? []} />
    <Button className="h-11 min-h-11" type="submit" disabled={busy || !currentLead}>Create thread</Button>
  </form>;
  const canCreateLead = 'canCreateLead' in snapshot && snapshot.canCreateLead === true;
  const replyByTurn = new Map(snapshot.messages.filter(message => message.role === 'assistant' && message.turnId !== null).map(message => [message.turnId, message.id]));
  const proposalsByMessage = new Map<number | null, TeamProposal[]>();
  for (const proposal of snapshot.proposals ?? []) {
    if (proposal.state === 'drafting') continue;
    const messageId = replyByTurn.get(proposal.turnId) ?? null;
    const group = proposalsByMessage.get(messageId) ?? [];
    group.push(proposal); proposalsByMessage.set(messageId, group);
  }
  const proposalsAt = (messageId: number | null) => <TeamProposals proposals={proposalsByMessage.get(messageId) ?? []} csrf={csrf} readOnly={revoked}
    onChanged={() => { void refresh().catch(() => setDisconnected(true)); }} />;
  return <section className="so-team-chat" aria-label={conversation?.visibility === 'private' ? 'Private thread' : 'Shared thread'}>
    <div className="so-team-toolbar">
      {active && !revoked && <div className="so-team-lead-select">
        <button type="button" className="flex min-h-11 w-full min-w-0 items-center gap-1" style={{ paddingInline: 4 }} aria-label={"Switch Lead, " + active.name}
          aria-haspopup="dialog" aria-expanded={!!picker} onClick={event => setPicker(event.currentTarget)}>
          <AgentFace shape={active.avatar_shape} color={active.avatar_color} accessory={active.avatar_accessory} size={32} status={expression} badge={false} />
          <span className="min-w-0 truncate" title={active.name}>{active.name}</span><KIcon name="chevron" small />
        </button>
        {picker && <LeadPicker snapshot={snapshot} selected={selectedLead} csrf={csrf} trigger={picker}
          close={() => setPicker(null)} create={canCreateLead ? () => { setPicker(null); setAddingLead(true); } : undefined} />}
      </div>}
      {conversation ? <><div className="so-team-title"><h2>{conversation.title}</h2>{active?.status === "paused" && <span>Paused</span>}</div><Disclosure summary={conversation.visibility === 'team' ? 'Shared' : 'Private'} className="so-team-audience"><h3>People</h3><ul>{snapshot.participants.filter(person => person.active).map(person => <li key={person.account}><span>{person.account}</span><span>{roleLabel[person.role]}</span>{snapshot.canManage && person.account !== user && <Button className="h-11 min-h-11" variant="ghost" onClick={() => { void execute('member', { conversationId: conversation.id, account: person.account, role: person.role, active: false, expectedRevision: conversation.revision }); }} disabled={busy}>Remove</Button>}</li>)}</ul>
        {snapshot.canManage && conversation.visibility === 'team' && <form className="so-team-form" onSubmit={event => { event.preventDefault(); const form = new FormData(event.currentTarget); void execute('member', { conversationId: conversation.id, account: form.get('account'), role: form.get('role'), active: true, expectedRevision: conversation.revision, joinLead: true, expectedLeadRevision: lead?.revision }); }}><label>Person<select name="account" required>{snapshot.accounts.filter(account => !snapshot.participants.some(person => person.account === account && person.active)).map(account => <option key={account}>{account}</option>)}</select></label><label>Access<select name="role" defaultValue="contributor">{Object.entries(roleLabel).map(([role, label]) => <option key={role} value={role}>{label}</option>)}</select></label><p className="so-team-small">Adds access to this thread and {lead?.name ?? 'the lead'} for these projects: {lead?.projects.map(project => project.split('/').pop()).join(', ')}. Private threads stay private.</p><Button className="h-11 min-h-11" type="submit" disabled={busy}>Add person</Button></form>}
        <p className="so-team-small">Projects: {conversation.projects.map(project => project.split('/').pop()).join(', ')}</p></Disclosure></> : <h2>{snapshot.leads.length ? 'Start a thread' : 'Shared threads'}</h2>}
    </div>
    <div className="so-team-content">
      {addingLead && canCreateLead && <form className="so-team-form" aria-label="New lead" onSubmit={event => { void create(event, 'create-lead'); }}><label>Lead name<Input name="name" required maxLength={120} autoFocus /></label><Projects projects={snapshot.projects} /><Appearance /><label>Working instructions<Textarea name="instructions" rows={3} /></label><div className="so-team-message-actions"><Button className="h-11 min-h-11" type="submit" disabled={busy || !snapshot.projects.length}>Create lead</Button><Button className="h-11 min-h-11" variant="ghost" type="button" onClick={() => setAddingLead(false)}>Cancel</Button></div></form>}
      {(problem || revoked) && <Alert tone="error">{problem || 'Your access changed.'}{revoked && <> <a href="/chat">Reopen Chat</a></>}</Alert>}
      {disconnected && !revoked && <Alert>Live updates disconnected. <Button className="h-11 min-h-11" variant="ghost" onClick={() => { void refresh().catch(() => setProblem('Updates are still unavailable. Your draft is saved.')); }}>Check messages</Button></Alert>}
      {!conversation && snapshot.leads.length > 0 && <>{snapshot.conversations.length > 0 && <nav className="so-team-room-list" aria-label="Threads">{snapshot.conversations.map(room => <a key={room.id} href={'/chat?conversation=' + encodeURIComponent(room.id)}><strong>{room.title}</strong><span>{room.visibility === 'team' ? 'Shared' : 'Private'}</span></a>)}</nav>}{createConversation}</>}
      {!conversation && snapshot.leads.length === 0 && <>{!canCreateLead && <p>Ask someone who manages a thread to invite you.</p>}{canCreateLead && <form className="so-team-form" onSubmit={event => { void create(event, 'create-lead'); }}><label>Lead name<Input name="name" defaultValue="Lead" required maxLength={120} /></label><Projects projects={snapshot.projects} /><Appearance /><Disclosure summary="Working instructions"><Textarea name="instructions" rows={4} placeholder="What should this lead focus on?" /></Disclosure><Button className="h-11 min-h-11" type="submit" disabled={busy || !snapshot.projects.length}>Create lead</Button></form>}</>}
      <WorkflowReviews key={revoked ? "revoked" : conversation?.id}>
      {conversation && <>{snapshot.messages.length === 0 && !snapshot.consultations?.length && <div className="so-team-empty"><h3>What would you like to work on?</h3><p>{conversation.visibility === 'team' ? 'People you invite can join this thread.' : 'Only you can read this thread.'}</p></div>}
      <ThreadView className="so-team-messages" items={threadItems} readMark={readMark} renderMessage={item => {
        const message = item.key.startsWith('lm:') ? byId.get(Number(item.key.slice(3))) : undefined;
        if (message === undefined) return undefined;
        return <article className={'so-team-message so-team-message--' + message.role} data-team-message={message.id}>
        <div className="so-team-message-meta">{message.role === "assistant" && lead && <AgentFace shape={lead.avatar_shape} color={lead.avatar_color} accessory={lead.avatar_accessory} status="unknown" size={24} />}<strong>{message.author}</strong>{teamMessageStatus(message) && <Badge tone={['failed', 'uncertain'].includes(message.status) ? 'danger' : 'neutral'}>{teamMessageStatus(message)}</Badge>}</div>
        {editing === message.id ? <form className="so-team-form" onSubmit={event => { event.preventDefault(); const form = new FormData(event.currentTarget); void execute('edit', { conversationId: conversation.id, messageId: message.id, expectedRevision: message.revision, text: form.get('text') }).then(value => { if (value) setEditing(null); }); }}><Label className="mb-1.5 grid gap-1.5 text-[13px] font-[550] leading-[inherit]" htmlFor={'team-edit-' + message.id}>Edit queued message</Label><Textarea id={'team-edit-' + message.id} name="text" defaultValue={message.text} required maxLength={2_000} rows={3} /><div><Button className="h-11 min-h-11" type="submit" disabled={busy}>Save edit</Button><Button className="h-11 min-h-11" variant="ghost" onClick={() => setEditing(null)}>Cancel</Button></div></form> : <p className="so-team-message-text">{messageText(message.text, conversation.id)}</p>}
        {message.error && <Alert tone="error">{message.error}</Alert>}
        {message.status === 'queued' && message.author === user && !revoked && <div className="so-team-message-actions"><Button className="h-11 min-h-11" variant="ghost" onClick={() => setEditing(message.id)} disabled={busy}>Edit</Button><Button className="h-11 min-h-11" variant="ghost" onClick={() => { void execute('withdraw', { conversationId: conversation.id, messageId: message.id, expectedRevision: message.revision }); }} disabled={busy}>Withdraw</Button></div>}
        {proposalsAt(message.id)}

      </article>;
      }} />{snapshot.truncated && <p className="so-team-small">Showing the most recent messages.</p>}</>}
      {conversation && !revoked && snapshot.canSend && snapshot.consultations !== undefined && <ConsultationCards thread={conversation.id} csrf={csrf} rows={snapshot.consultations} refresh={() => void refresh().catch(() => setDisconnected(true))} />}
      {proposalsAt(null)}
      </WorkflowReviews>
      <div ref={end} />
      <Disclosure summary="Threads" className="so-team-settings">{conversation && <><nav className="so-team-room-list" aria-label="Other threads">{snapshot.conversations.filter(room => room.id !== conversation.id).map(room => <a key={room.id} href={'/chat?conversation=' + encodeURIComponent(room.id)}>{room.title}</a>)}</nav><h3>New thread</h3>{createConversation}</>}<a href="/chat?private=1">Private chat</a>{snapshot.canManage && lead && <Disclosure summary="Lead settings"><form key={lead.revision} className="so-team-form" onSubmit={event => { event.preventDefault(); const form = new FormData(event.currentTarget); void execute('update-lead', { leadId: lead.id, expectedRevision: lead.revision, ...profileFields(form), name: form.get('name'), instructions: form.get('instructions'), status: form.get('status') }); }}><label>Lead name<Input name="name" defaultValue={lead.name} required maxLength={120} /></label><Appearance lead={lead} /><label>Working instructions<Textarea name="instructions" defaultValue={lead.instructions} rows={4} /></label><label>Status<select name="status" defaultValue={lead.status}><option value="active">Active</option><option value="paused">Paused</option></select></label><p className="so-team-small">Projects: {lead.projects.map(project => project.split('/').pop()).join(', ')}</p><Button className="h-11 min-h-11" type="submit" disabled={busy}>Save lead</Button></form></Disclosure>}</Disclosure>
    </div>
    {conversation && <div className="so-team-composer"><TeamConsent canConfigure={!!canConfigure} snapshot={snapshot} execute={execute} busy={busy} />{snapshot.canSend && !revoked ? <form onSubmit={event => { void send(event); }}><ComposerPickerMenu menu={markdown.menu} />
      {markdown.snippet && <Button variant="ghost" type="button" className="min-h-11" aria-expanded={expanded}
        aria-controls="team-message" onClick={() => setExpanded(!expanded)}>
        <KIcon name="chevron" small className={expanded ? "rotate-180" : ""} />
        {expanded ? "Collapse" : "Expand"} pasted text
      </Button>}
      <Label htmlFor="team-message" className="so-sr-only">Message {lead?.name ?? 'the lead'}</Label><Textarea id="team-message" style={{ maxHeight: markdown.snippet && !expanded ? 80 : "min(220px, 30dvh)" }} rows={3} placeholder={'Message ' + (lead?.name ?? 'your lead')} ref={box} {...markdown.input} disabled={busy || draft.uncertain} maxLength={2_000} /><div className="so-team-compose-actions">{running && <Button className="h-11 min-h-11" variant="secondary" onClick={stopTurn} disabled={busy}>Stop</Button>}{draft.uncertain ? <Button className="h-11 min-h-11" onClick={() => { void refresh().then(() => { if (state.current.draft.uncertain) { setCheckedMissing(true); setProblem('This message is not in saved history. You can send the saved message with its original request identity.'); } }).catch(() => setProblem('Saved messages could not be checked. Your draft is preserved.')); }}>Check messages</Button> : <Button className="h-11 min-h-11" type="submit" disabled={busy || !draft.text.trim() || !snapshot.chatAuthorization?.enabled}>{busy ? 'Saving…' : 'Send'}</Button>}{draft.uncertain && checkedMissing && <Button className="h-11 min-h-11" disabled={busy} onClick={() => { void execute('send', { conversationId: conversation.id, text: draft.text, requestId: draft.requestId }).then(result => { if (result) storeDraft(fresh()); }); }}>Send saved message</Button>}</div></form> : !revoked && <p className="so-team-small">{lead?.status === "paused" ? "This Lead is paused." : "Ask a thread manager for access."} <a href="/chat?private=1">Open private chat</a></p>}{markdown.problem && <Alert tone="error">{markdown.problem}</Alert>}{storageProblem && <Alert>Keep this tab open until your message is sent; draft storage is unavailable.</Alert>}</div>}
  </section>;
}
function TeamConsent({ snapshot, execute, busy, canConfigure }: { canConfigure: boolean; snapshot: TeamSnapshot; execute: (operation: TeamOperation, args: Record<string, unknown>) => Promise<TeamResponse | null>; busy: boolean }) {
  const auth = snapshot.chatAuthorization;
  if (!snapshot.selected || !auth || !snapshot.canSend) return null;
  if (auth.waitingReason && auth.enabled) return <Alert>{auth.waitingReason}</Alert>;
  if (auth.waitingReason) return !canConfigure ? <Alert>Ask a workspace operator to set up the Lead.</Alert> : <Alert>{auth.waitingReason} <a href="/settings/lead">Lead settings</a></Alert>;
  if (auth.enabled) return null;
  return <div className="so-team-consent"><p>Enable {auth.provider} · {auth.model} for your messages in this thread, using the installation’s configured provider account.</p><p>{auth.dailyTurns > 0 ? `${auth.dailyTurns} turns per day` : 'No daily limit'}{auth.weeklyCeilingUsd === null ? '. Your provider subscription limits apply.' : `, $${auth.weeklyCeilingUsd} per week and $${auth.conversationCeilingUsd} for this thread.`} Execution approvals still apply.</p><Button className="h-11 min-h-11" disabled={busy} onClick={() => { void execute('authorize', { conversationId: snapshot.selected!.id, termsDigest: auth.termsDigest, ceilingUsd: auth.conversationCeilingUsd }); }}>Enable chat</Button></div>;
}

/** The draft a server or hydrating render shows (render-env.ts): this tab's saved one is read once the page has hydrated. */
function unsaved(): Draft { return { text: '', requestId: '', uncertain: false }; }
