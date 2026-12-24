import { lazy, Suspense, useEffect, useState, type ReactNode } from "react";
import type { BrowserProjectState, BrowserWorkspace } from "../browser-workspace.js";
import type { SheetRead } from "./needs-list.js";
import { shortcutsHref } from "./bindings.js";
import { withNeedsOrder, type NeedsOrder } from "./needs-order.js";
import { Account, Activity, hasNeedsFilter, RailProjects, ShellOverlay, useNeeds, type Needs } from "./shell.js";
import { KButton, KDockNeeds, KIcon, KOverlay } from "./ui/kit/index.js";

export function PhoneHeader({ workspace, title, back, states, current, trailing }: { workspace: BrowserWorkspace; title: string; back?: string | null; states: BrowserProjectState[] | null; current: string | null; trailing?: ReactNode }) {
  const [settings, setSettings] = useState<HTMLElement | null>(null);
  const [projects, setProjects] = useState<HTMLElement | null>(null);
  const view = workspace.view;
  const Title = (!view && workspace.conversation) || view?.kind === "work" || view?.kind === "roadmap" || view?.kind === "roadmap-item" ||
    view?.kind === "library" || view?.kind === "whats-new" || view?.kind === "archive" || (view?.kind === "agents" && !view.selected) ? "h1" : "p";
  const work = view?.kind === "work" && !view.deck && view.list.layout !== "board" &&
    ["all", "needs-you"].includes(view.list.tabs.find(tab => tab.active)?.key ?? "all");
  return <header className="so-ph">
    {back ? <a className="k-btn k-btn-ghost k-btn-icon" href={back} aria-label="Back"><KIcon name="back" /></a>
      : <a className="k-btn k-btn-ghost k-btn-icon" href="/tasks/new" aria-label="New task"><KIcon name="plus" /></a>}
    {work ? <button className="so-ph-t" aria-haspopup="dialog" onClick={event => setProjects(event.currentTarget)}>
      <span>{view.projectName}</span><KIcon name="chevron" small /></button>
      : <Title className="so-ph-t">{title}
        {view?.kind !== "library" && view?.kind !== "library-item" && workspace.projects.length > 1 && workspace.needsYou && <span className="k-dock-needs-s">{workspace.needsYou.scope === null
          ? "All projects" : workspace.projects.find(one => one.path === workspace.needsYou?.scope)?.name}</span>}
      </Title>}
    {trailing}
    {!workspace.sensitive && states && work && <Activity states={states} phone />}
    <NeedsDock workspace={workspace} />
    <KButton variant="ghost" iconOnly="settings" label="Settings" aria-haspopup="dialog" onClick={event => setSettings(event.currentTarget)} />
    {projects && <KOverlay kind="sheet" id="phone-projects" title="Projects" trigger={projects} onClose={() => setProjects(null)}>
      <a className="so-nav" href="/" aria-current={current === null ? "true" : undefined}>All projects</a>
      <RailProjects workspace={workspace} states={workspace.sensitive ? null : states} current={current} />
    </KOverlay>}
    {settings && <KOverlay kind="sheet" id="phone-settings" title="Settings" trigger={settings} onClose={() => setSettings(null)}>
      <a className="so-nav" href="/settings">All settings</a>
      <a className="so-nav" href="/settings/general?section=appearance">Appearance</a>
      <a className="so-nav" href={shortcutsHref}>Keyboard shortcuts</a>
      <a className="so-nav" href="/projects">Manage projects</a>
      <Account workspace={workspace} />
    </KOverlay>}
  </header>;
}

const loadList = () => import("./needs-list.js");
/** What the Needs-you list holds, read from the Tasks list it opens (the same rows, in the same groups), in the order
 * asked (null: this browser's own). */
async function readNeeds(href: string, order: NeedsOrder | null) {
  const url = new URL(order === null ? href : withNeedsOrder(href, order), window.location.origin);
  url.searchParams.set("format", "workspace");
  const [list, response] = await Promise.all([
    loadList(),
    fetch(url.pathname + url.search, { credentials: "same-origin", cache: "no-store", headers: { accept: "application/json" }, signal: AbortSignal.timeout(12_000) }),
  ]);
  return list.readRows(href, response);
}

const NeedsList = lazy(() => loadList().catch(() => ({
  default: ({ needs }: { needs: Needs }) => <div className="k-sheet-h">
    <p className="so-sheet-line" role="alert">Couldn’t load the list. <a className="k-link" href={needs.href}>Open it in Work</a></p>
    <KButton variant="ghost" iconOnly="x" label="Close" data-k-close="" />
  </div>,
})));

function NeedsSheet({ needs }: { needs: Needs }) {
  const [read, setRead] = useState<SheetRead>({ state: "loading" });
  // The order chosen here (null: this browser's own, as the server reads it); the server sorts the list again.
  const [asked, setAsked] = useState<NeedsOrder | null>(null);
  useEffect(() => {
    let live = true;
    readNeeds(needs.href, asked).then(found => { if (live) setRead({ state: "ready", ...found }); }, () => { if (live) setRead({ state: "failed" }); });
    return () => { live = false; };
  }, [needs.href, asked]);
  return <Suspense fallback={<p className="so-sheet-line" role="status">Loading…</p>}>
    <NeedsList needs={needs} read={read} asked={asked} onChange={next => { setAsked(next); setRead({ state: "loading" }); }} />
  </Suspense>;
}

/** One tap in the phone header. A read failure still offers the full list in Work. */
export function NeedsDock({ workspace }: { workspace: BrowserWorkspace }) {
  const needs = useNeeds(workspace);
  const [sheet, setSheet] = useState<HTMLElement | null>(null);
  if (hasNeedsFilter(workspace) || (!needs.count && !sheet)) return null;
  return <>
    <KDockNeeds count={needs.count} saturated={needs.saturated} label={needs.label} onOpen={event => setSheet(event.currentTarget)} />
    {sheet && <ShellOverlay className="k-sheet so-needs-sheet" label="Needs you" trigger={sheet} onClose={() => setSheet(null)}>
      <NeedsSheet needs={needs} />
    </ShellOverlay>}
  </>;
}
