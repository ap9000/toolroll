/**
 * The app shell (UI revamp wave B; prototype app.js `rail`, `phoneHeader`, `dock`): the slim rail at a desk, the
 * phone header (menu · title · Needs you · search). The phone dock is reserved for the page’s own primary action.
 * Every Needs-you figure here reads the one count the server sends (`workspace.needsYou`, the Tasks list's own count
 * for its scope), so the rail, the header and Home never disagree.
 */
import { Fragment, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { createPortal } from "react-dom";
import { VOCABULARY } from "../design/vocabulary.js";
import { LIBRARY_LABEL } from "../contracts/library-types.js";
import type { BrowserProjectState, BrowserTaskRow, BrowserTasksView, BrowserWorkspace, BrowserWorkView } from "../browser-workspace.js";
import { KButton, KChip, KCount, KDockNeeds, KGroup, KIcon, KOverlay, RowStatusGlyph } from "./ui/kit/index.js";
import { STATE_WORDS } from "../agent-state-words.js";
import { isPhone, openMenu, openOverlay } from "./ui/kit/behavior.js";
import type { KitIcon } from "../design/kit.js";
import { PostForm } from "./ui/index.js";
import { chimeOn, setChime } from "./chime.js";
import { ASK_LABEL } from "../needs-you.js";
import { useLiveConnection } from "./live.js";
import { ON_SERVER, useBrowserState } from "./render-env.js";
import { keepNeedsOrder, NeedsOrderSelect, withNeedsOrder, workNeedGroups, type NeedsOrder } from "./needs-order.js";

/** The one Needs-you count, its words and the list it opens. */
export type Needs = { count: number; saturated: boolean; label: string; href: string; scope: string | null };
function needsOf(workspace: BrowserWorkspace): Needs {
  if (workspace.needsYou) return { ...workspace.needsYou };
  // A server without the field: the count the Work row carries (the same Tasks count).
  const work = workspace.navigation.find(item => item.label === "Work" || item.label === "Home" || item.label === "Tasks");
  const count = work?.count ?? 0;
  return { count, saturated: false, scope: null, label: work?.countLabel ?? `${count} ${count === 1 ? "needs" : "need"} you`, href: "/?view=needs-you" };
}

/**
 * The one Needs-you count, kept current on every page (UI revamp wave B): the page's own read sets it, a page that
 * re-reads its workspace sets it again, and when work moves the summary room's snapshot carries the same count (the
 * Tasks list's own figure: every project's in `needsYou`, each project's on its row), so the rail, the phone shortcut, its sheet
 * and the tab title never disagree or go stale, and no page reads a whole list again just for its number. A sensitive
 * page holds no live connection, so there it changes only with the page.
 */
const shared = { from: undefined as unknown, value: null as Needs | null, listeners: new Set<() => void>() };
function publish(href: string, count: number): void {
  if (shared.value === null || shared.value.href !== href || shared.value.count === count) return;
  shared.value = { ...shared.value, count, label: shared.value.label.replace(/^\d+\+?\s+needs?\b/, `${count} ${count === 1 ? "needs" : "need"}`), saturated: false };
  for (const listener of [...shared.listeners]) listener();
}
export function useNeeds(workspace: BrowserWorkspace): Needs {
  // The server's render (ssr.tsx) keeps nothing between requests: the page's own count, never the shared one.
  if (ON_SERVER) return needsOf(workspace);
  if (shared.from !== workspace.needsYou) { shared.from = workspace.needsYou; shared.value = needsOf(workspace); }
  const [, render] = useState(0);
  useEffect(() => {
    const listener = () => render(n => n + 1);
    shared.listeners.add(listener);
    return () => { shared.listeners.delete(listener); };
  }, []);
  return shared.value ?? needsOf(workspace);
}
/** Work moved (a summary snapshot): the count for the list the badge opens, from the snapshot's own figures. Its
 * scope is every project (`total`, null when the snapshot has none) or one project (that project's row); a figure the
 * snapshot doesn't carry leaves the count as the page read it. */
export function publishNeeds(states: readonly BrowserProjectState[], total: number | null): void {
  const value = shared.value;
  if (value === null) return;
  const count = value.scope === null ? total : states.find(one => one.path === value.scope && one.others !== true)?.needsYou ?? null;
  if (count !== null) publish(value.href, count);
}

const NAV_ICONS: Record<string, KitIcon> = { Chat: "chat", Work: "tasks", [LIBRARY_LABEL]: "file", Home: "home", Tasks: "tasks", Flows: "flows", Agents: "agents", Projects: "projects", Settings: "settings" };
export const OPEN_SEARCH_EVENT = "so:open-search";
const openSearch = (trigger?: HTMLElement | null): void => { window.dispatchEvent(new CustomEvent(OPEN_SEARCH_EVENT, { detail: trigger ?? null })); };

function Brand() {
  return <a className="so-rail-brand" href="/"><span className="so-brand-mark" aria-hidden="true"><i /><i /><i /></span>Toolroll</a>;
}

/** Work already offers this count and destination in its filters. */
function hasNeedsFilter({ view }: BrowserWorkspace) {
  return view?.kind === "work" && view.list.tabs.some(tab => tab.key === "needs-you");
}
function Destinations({ workspace, needs }: { workspace: BrowserWorkspace; needs: Needs }) {
  return <>{workspace.navigation.map(item => {
    // Across projects the rail needs its total alongside the individual project counts.
    const counted = (item.label === "Work" || item.label === "Home") && needs.count > 0
      && (workspace.projects.length > 1 || !hasNeedsFilter(workspace));
    const threads = item.href === "/chat" && item.active && workspace.sharedThreadsHref;
    const inThreads = threads && workspace.team != null;
    return <Fragment key={item.href}>
      <a className="so-nav" href={item.href} aria-current={item.active && !inThreads ? "page" : undefined}>
        <KIcon name={NAV_ICONS[item.label] ?? "more"} /><span className="so-nav-l">{item.label}</span>
        {counted && <><span className="k-count ink" title={needs.label} aria-hidden="true" data-needs-count>{needs.count}{needs.saturated ? "+" : ""}</span><span className="k-sr">{`, ${needs.label}`}</span></>}
      </a>
      {threads && <a className="so-nav so-nav-sub" href={threads} aria-current={inThreads ? "page" : undefined}>
        <KIcon name="chat" small /><span className="so-nav-l">Shared threads</span>
      </a>}
    </Fragment>;
  })}</>;
}

const stateTone = { "needs-you": "needs", failed: "failed", stuck: "ask", paused: "ask", working: "live", done: "done", waiting: "", idle: "" } as const;
const { groups } = VOCABULARY;
const activityGroups = [groups.blocked, groups.working, groups.done] as const;

/** Use the same permission-filtered live snapshot as the project list, including its limit. */
function Activity({ states, phone = false }: { states: BrowserProjectState[]; phone?: boolean }) {
  const anchor = useRef<HTMLSpanElement>(null);
  const [trigger, setTrigger] = useState<HTMLElement | null>(null);
  useEffect(() => {
    const key = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.key !== "." || !(event.metaKey || event.ctrlKey) || event.shiftKey ||
        event.altKey || event.repeat || event.isComposing || event.keyCode === 229 || isPhone() !== phone ||
        (event.target instanceof Element && event.target.closest("input,textarea,select,[contenteditable],[role=textbox]"))) return;
      if (!trigger && document.querySelector('[aria-modal="true"]')) return;
      event.preventDefault();
      setTrigger(trigger ? null : anchor.current?.querySelector("button") ?? null);
    };
    document.addEventListener("keydown", key);
    return () => document.removeEventListener("keydown", key);
  }, [phone, trigger]);
  const rows = trigger ? states.flatMap(project => project.tasks.flatMap(task =>
    task.state === "idle" || task.state === "waiting" ? [] : [{ project, task,
      group: task.state === "working" ? groups.working : task.state === "done" ? groups.done : groups.blocked }])) : [];
  const more = states.some(one => one.more > 0 || one.others);
  return <span className="so-activity" data-live ref={anchor}>
    <KButton variant="ghost" {...(phone ? { iconOnly: "bolt" } : { lead: "bolt" })} label="Activity"
      aria-keyshortcuts="Meta+. Control+." aria-haspopup="dialog" aria-expanded={!!trigger} onClick={event => setTrigger(event.currentTarget)} />
    {trigger && <KOverlay kind="popover" title="Activity" trigger={trigger} onClose={() => setTrigger(null)}>
      <div className="so-activity-list">
        {activityGroups.map(group => {
          const members = rows.filter(row => row.group === group);
          return members.length > 0 && <section key={group}>
            <KGroup label={group} />
            {members.map(({ task, project }) => <a className="so-ti" href={task.href} key={task.id}>
              <RowStatusGlyph tone={stateTone[task.state]} />
              <span className="so-ti-t">{task.title}</span>
              <span className="so-ti-m">{[project.name, task.line || STATE_WORDS[task.state]].join(" · ")}</span>
            </a>)}
          </section>;
        })}
        {!rows.length && !more && <p className="k-note">No recent activity.</p>}
        {more && <a className="k-link" href="/">View all work</a>}
      </div>
    </KOverlay>}
  </span>;
}

/** The projects in view, each with what needs this person there (the live project summary, when the page has it), each
 * filtering Work to that project; and Manage projects, always (adding and opening projects live there). */
function RailProjects({ workspace, states, current }: { workspace: BrowserWorkspace; states: BrowserProjectState[] | null; current: string | null }) {
  // Each project's figure is only ever the one Needs-you count for that project (never the summary's own sum): the
  // live snapshot's when it carries one, else the page's.
  const pageNeeds = (path: string) => workspace.needsYouByProject?.find(one => one.path === path)?.count ?? 0;
  const rows = states !== null && states.length > 0
    ? states.filter(one => one.path !== null && !one.others).map(one => ({ state: one.state, key: one.path!, name: one.name, href: workHrefOf(one.path!), needs: one.needsYou ?? pageNeeds(one.path!) }))
    : workspace.projects.map(one => ({ state: null, key: one.path, name: one.name, href: workHrefOf(one.path), needs: pageNeeds(one.path) }));
  // Keep the breakdown where it adds information beyond the Work total.
  const scope = workspace.needsYou?.scope;
  const repeated = scope === null && rows.length === 1 ? rows[0]?.key : scope === current ? scope : null;
  const managing = new URL(workspace.path, "http://local").pathname.startsWith("/projects");
  return <nav aria-label="Projects" className="so-rail-projects" data-live data-sidebar-slot="projects">
    <p className="so-rail-h">Projects</p>
    {rows.map(row => <a key={row.key} className="so-nav so-nav-sub" href={row.href} aria-current={row.key === current ? "true" : undefined} title={row.name}>
      {row.state && row.state !== "idle"
        ? <span className="so-project-state" title={STATE_WORDS[row.state]}><RowStatusGlyph tone={stateTone[row.state]} /><span className="k-sr">{STATE_WORDS[row.state]}</span></span>
        : <KIcon name="folder" />}<span className="so-nav-l">{row.name}</span>
      {row.needs > 0 && !workspace.sensitive && row.key !== repeated && <span className="so-nav-n k-num" aria-label={`${row.needs} ${row.needs === 1 ? "needs" : "need"} you`}>{row.needs}</span>}
    </a>)}
    <a className="so-nav so-nav-sub so-nav-manage" href="/projects" aria-current={managing ? "page" : undefined} data-manage-projects><KIcon name="projects" small /><span className="so-nav-l">Manage projects</span></a>
  </nav>;
}

/** Who is signed in, and what stands in for a password on this computer right now. */
function Account({ workspace }: { workspace: BrowserWorkspace }) {
  const signOut = useRef<HTMLFormElement>(null);
  const forget = useRef<HTMLFormElement>(null);
  const [chime, setChimeState] = useBrowserState(() => false, chimeOn);
  // A remembered password is said in this menu, not on every page: only a password typed in this session makes one.
  const remembered = workspace.fresh && !workspace.sensitive ? workspace.fresh : null;
  const menu = (trigger: HTMLElement) => {
    const items = [
      ...(remembered !== null ? [{ label: `Forget remembered password · ${remembered.minutes} min left`, act: () => { forget.current?.requestSubmit(); } }] : []),
      ...(workspace.usage && !workspace.sensitive ? [{ label: `Plan use · ${workspace.usage.text}`, act: () => { window.location.assign(workspace.usage!.href); } }] : []),
      ...(!workspace.sensitive && workspace.projectStates !== undefined ? [{ label: chime ? "Turn the chime off" : "Chime when something needs me", act: () => { setChime(!chime); setChimeState(!chime); } }] : []),
      { label: "Sign out", act: () => { signOut.current?.requestSubmit(); } },
    ];
    openMenu(trigger, workspace.user || "Account", items);
  };
  return <div className="so-acct">
    <div className="so-acct-row"><span className="so-av" aria-hidden="true">{(workspace.user || "?").slice(0, 1).toUpperCase()}</span>
      <span className="so-acct-name" title={workspace.user}>{workspace.user}</span>
      <KButton variant="ghost" sm iconOnly="more" label="Account" onClick={event => menu(event.currentTarget)} />
    </div>
    <div data-live data-sidebar-slot="chips">{remembered !== null ? <PostForm action={remembered.forget} ref={forget} hidden data-fresh-chip>
      <input type="hidden" name="return" value={workspace.path} />
    </PostForm> : workspace.passwordless ? <p className="so-acct-note">Approvals need no password</p> : null}</div>
    <PostForm action="/logout" ref={signOut} hidden />
  </div>;
}

/** The desk rail: the brand with New task as a plus beside it, Search (⌘K), the destinations (Library after Home), the
 * projects, and the account. */
export function Rail({ workspace, states, current }: { workspace: BrowserWorkspace; states: BrowserProjectState[] | null; current: string | null }) {
  const needs = useNeeds(workspace);
  return <nav className="so-rail" aria-label="Main">
    <div className="so-rail-top"><Brand /><span className="k-grow" />
      <a className="k-btn k-btn-ghost k-btn-sm k-btn-icon" href="/tasks/new" aria-label="New task" title="New task"><KIcon name="plus" /></a></div>
    {/* The search page is the fallback; the panel opens in place (never on a sensitive page, which has no palette). */}
    <a className="so-nav" href="/search" data-rail-search onClick={event => { if (workspace.sensitive || event.metaKey || event.ctrlKey) return; event.preventDefault(); openSearch(event.currentTarget); }}>
      <KIcon name="search" /><span className="so-nav-l">Search</span><kbd className="so-kbd" aria-hidden="true">⌘K</kbd></a>
    {!workspace.sensitive && states && <Activity states={states} />}
    <Destinations workspace={workspace} needs={needs} />
    <RailProjects workspace={workspace} states={workspace.sensitive ? null : states} current={current} />
    <span className="k-grow" />
    <Account workspace={workspace} />
  </nav>;
}

/** A panel the kit's overlay rules govern (role=dialog, inert behind, Escape, scrim, focus back to its trigger). */
export function ShellOverlay({ className, label, trigger, dim = true, onClose, children }: { className: string; label: string; trigger: HTMLElement | null; dim?: boolean; onClose: () => void; children: ReactNode }) {
  const panel = useRef<HTMLDivElement>(null);
  const closed = useRef(onClose);
  closed.current = onClose;
  useLayoutEffect(() => {
    const node = panel.current;
    if (!node) return;
    let settled = false;
    const close = openOverlay(node, trigger, { dim, onClose: () => { settled = true; closed.current(); } });
    return () => { if (!settled) close(); };
  }, [trigger, dim]);
  return createPortal(<div ref={panel} className={className} role="dialog" aria-modal="true" aria-label={label} tabIndex={-1}>{children}</div>, document.body);
}

/** The phone's navigation: the same destinations as the rail, in a sheet. */
function NavSheet({ workspace, trigger, onClose, states, current }: { workspace: BrowserWorkspace; trigger: HTMLElement | null; onClose: () => void; states: BrowserProjectState[] | null; current: string | null }) {
  const needs = useNeeds(workspace);
  return <ShellOverlay className="k-sheet so-nav-sheet" label="Navigation" trigger={trigger} onClose={onClose}>
    <div className="k-sheet-h"><div className="k-sheet-ht"><h2><span className="so-brand-mark" aria-hidden="true"><i /><i /><i /></span>Toolroll</h2></div>
      <KButton variant="ghost" iconOnly="x" label="Close" data-k-close="" /></div>
    <div className="k-sheet-b so-nav-sheet-b">
      <a className="so-nav" href="/tasks/new"><KIcon name="plus" /><span className="so-nav-l">New task</span></a>
      <Destinations workspace={workspace} needs={needs} />
      <RailProjects workspace={workspace} states={workspace.sensitive ? null : states} current={current} />
      <Account workspace={workspace} />
    </div>
  </ShellOverlay>;
}

/** The phone header: the menu (or Back), the screen's title, and Search. Hidden at a desk. */
export function PhoneHeader({ workspace, title, back, states, current, trailing }: { workspace: BrowserWorkspace; title: string; back?: string | null; states: BrowserProjectState[] | null; current: string | null; trailing?: ReactNode }) {
  const [sheet, setSheet] = useState<HTMLElement | null>(null);
  const view = workspace.view;
  const Title = (!view && workspace.conversation) || view?.kind === "work" || view?.kind === "roadmap" || view?.kind === "roadmap-item" ||
    view?.kind === "library" || view?.kind === "archive" || (view?.kind === "agents" && !view.selected) ? "h1" : "p";
  const work = view?.kind === "work" && !view.deck && view.list.layout !== "board" &&
    ["all", "needs-you"].includes(view.list.tabs.find(tab => tab.active)?.key ?? "all");
  return <header className="so-ph">
    {back ? <a className="k-btn k-btn-ghost k-btn-icon" href={back} aria-label="Back" title="Back"><KIcon name="back" /></a>
      : <KButton variant="ghost" iconOnly="menu" label="Open navigation" aria-haspopup="dialog" onClick={event => setSheet(event.currentTarget)} />}
    {work ? <span className="so-ph-t">{view.projectName}</span> : <Title className="so-ph-t">{title}
      {view?.kind !== "library" && view?.kind !== "library-item" && workspace.projects.length > 1 && workspace.needsYou && <span className="k-dock-needs-s">{workspace.needsYou.scope === null
        ? "All projects" : workspace.projects.find(one => one.path === workspace.needsYou?.scope)?.name}</span>}
    </Title>}
    {trailing}
    {!workspace.sensitive && states && work && <Activity states={states} phone />}
    <NeedsDock workspace={workspace} />
    {!workspace.sensitive && <KButton variant="ghost" iconOnly="search" label="Search" onClick={event => openSearch(event.currentTarget)} />}
    {sheet && <NavSheet workspace={workspace} trigger={sheet} onClose={() => setSheet(null)} states={states} current={current} />}
  </header>;
}

type SheetRow = { id: string; title: string; href: string; project: string | null; age: string; word: BrowserTaskRow["word"]; group: string };
type SheetRead = { state: "loading" } | { state: "failed" } | { state: "ready"; rows: SheetRow[]; more: boolean; order: NeedsOrder };

const ASK_WORD: Record<string, string> = { decide: "Decision", review: "Review needed", unblock: "Blocked" };
/** What the Needs-you list holds, read from the Tasks list it opens (the same rows, in the same groups), in the order
 * asked (null: this browser's own). */
async function readNeeds(href: string, order: NeedsOrder | null): Promise<{ rows: SheetRow[]; more: boolean; order: NeedsOrder }> {
  const url = new URL(order === null ? href : withNeedsOrder(href, order), window.location.origin);
  url.searchParams.set("format", "workspace");
  const response = await fetch(url.pathname + url.search, { credentials: "same-origin", cache: "no-store", headers: { accept: "application/json" }, signal: AbortSignal.timeout(12_000) });
  if (!response.ok || response.redirected) throw new Error("unavailable");
  const data = await response.json() as { view?: BrowserTasksView | BrowserWorkView | null };
  const read = data.view;
  // Work's Needs you: every ask it lists (tasks, held publications, flow cards, setup steps), in its groups.
  if (read?.kind === "work") {
    publish(href, read.list.needsYou);
    // The waiting tasks ride the list's own rows (`need`), the other asks the groups: the sheet lists both.
    const groups = workNeedGroups(read);
    return { rows: groups.flatMap(group => group.rows.map(row => ({ ...row, group: group.label,
      href: row.action?.label === "Open result" ? row.action.href : row.href,
      word: row.task?.word ?? { word: ASK_WORD[group.key] ?? "Needs you", tone: "ask" as const } }))), more: groups.some(group => group.count > group.rows.length), order: read.list.order ?? "newest" };
  }
  const view = read;
  if (!view || view.kind !== "tasks") throw new Error("unavailable");
  const label = (group: string): string => group in ASK_LABEL ? ASK_LABEL[group as keyof typeof ASK_LABEL] : "Waiting on you";
  publish(href, view.needsYou);
  return {
    rows: view.rows.map(row => ({ ...row, group: label(row.group) })),
    more: view.pages.next !== null, order: view.order ?? "newest",
  };
}

/** The phone's Needs-you list: one tap from anywhere, grouped by what each asks. */
function NeedsSheet({ needs, trigger, onClose }: { needs: Needs; trigger: HTMLElement | null; onClose: () => void }) {
  const [read, setRead] = useState<SheetRead>({ state: "loading" });
  // The order chosen here (null: this browser's own, as the server reads it); the server sorts the list again.
  const [asked, setAsked] = useState<NeedsOrder | null>(null);
  useEffect(() => {
    let live = true;
    readNeeds(needs.href, asked).then(found => { if (live) setRead({ state: "ready", ...found }); }, () => { if (live) setRead({ state: "failed" }); });
    return () => { live = false; };
  }, [needs.href, asked]);
  const order = read.state === "ready" ? read.order : asked ?? "newest";
  const groups: { label: string; rows: SheetRow[] }[] = [];
  if (read.state === "ready") for (const row of read.rows) {
    const group = groups.find(one => one.label === row.group);
    if (group) group.rows.push(row); else groups.push({ label: row.group, rows: [row] });
  }
  return <ShellOverlay className="k-sheet so-needs-sheet" label="Needs you" trigger={trigger} onClose={onClose}>
    <div className="k-sheet-h"><div className="k-sheet-ht"><h2 aria-label={needs.label}>Needs you <KCount n={needs.count} ink />{needs.saturated && "+"}</h2></div>
      {(read.state === "ready" ? read.rows.length > 1 : asked !== null) && <span data-needs-order={order}><NeedsOrderSelect order={order} onChange={next => { keepNeedsOrder(next); setAsked(next); setRead({ state: "loading" }); }} /></span>}
      <KButton variant="ghost" iconOnly="x" label="Close" data-k-close="" /></div>
    <div className="k-sheet-b">
      {read.state === "loading" && <p className="so-sheet-line" role="status">Loading…</p>}
      {read.state === "failed" && <p className="so-sheet-line" role="alert">Couldn’t load the list. <a className="k-link" href={needs.href}>Open it in Work</a></p>}
      {read.state === "ready" && read.rows.length === 0 && <p className="so-sheet-line">Nothing needs you.</p>}
      {groups.map(group => <div key={group.label}>
        <p className="so-tri-g">{group.label}</p>
        {group.rows.map(row => <a key={row.id} className="so-ti" href={row.href}>
          <span className="so-ti-t">{row.title}</span>
          <span className="so-ti-m"><KChip {...row.word} />{row.project && <span>{row.project}</span>}<span className="k-num">{row.age}</span></span>
        </a>)}
      </div>)}
      {read.state === "ready" && read.more && <p className="so-sheet-line"><a className="k-link" href={needs.href}>See them all in Work</a></p>}
    </div>
  </ShellOverlay>;
}

/** One tap in the phone header. A read failure still offers the full list in Work. */
export function NeedsDock({ workspace }: { workspace: BrowserWorkspace }) {
  const needs = useNeeds(workspace);
  const [sheet, setSheet] = useState<HTMLElement | null>(null);
  if (hasNeedsFilter(workspace) || (!needs.count && !sheet)) return null;
  return <>
    <KDockNeeds count={needs.count} saturated={needs.saturated} label={needs.label} onOpen={event => setSheet(event.currentTarget)} />
    {sheet && <NeedsSheet needs={needs} trigger={sheet} onClose={() => setSheet(null)} />}
  </>;
}

/** A dropped line is often back within a second or two: say "Reconnecting…" only once it has lasted this long. */
const LIVE_STATE_DELAY_MS = 1_500;

/**
 * Where the page's live connection stands, in one small line (fluid pages slice 1a): "Reconnecting…" while the stream
 * is down and being tried again, "Offline" when the browser is offline and the stream can't reach Toolroll. Nothing
 * while it is fine, while the page reads no stream, or when signed out (the page's own read says that). Neutral words,
 * no colour: it is a resource state, never a wait on the person. `quietOffline`: the page already says it is offline
 * (a chat's composer), so it isn't said twice.
 */
export function LiveState({ quietOffline = false }: { quietOffline?: boolean }) {
  const state = useLiveConnection();
  const [late, setLate] = useState(false);
  useEffect(() => {
    if (state !== "reconnecting") { setLate(false); return; }
    const timer = window.setTimeout(() => setLate(true), LIVE_STATE_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [state]);
  const words = state === "offline" ? (quietOffline ? null : "Offline") : state === "reconnecting" && late ? "Reconnecting…" : null;
  return <div className="so-live-state" role="status" data-live-indicator={words === null ? undefined : state}>{words !== null && <KChip word={words} />}</div>;
}

/** Work, filtered to one project. */
function workHrefOf(path: string): string { return `/?project=${encodeURIComponent(path)}`; }
