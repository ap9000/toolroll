import { useEffect, useId, useMemo, useRef, useState } from "react";
import type { BrowserWorkspace } from "../../browser-workspace.js";
import type { CommandCatalog } from "../../contracts/command-catalog.js";
import type { KitIcon } from "../../design/kit.js";
import { ROADMAP_KEY_EVENT, type RoadmapShortcutAction } from "../../keymap-global.js";
import { KButton, KIcon, KInput } from "../ui/kit/index.js";
import { isPhone } from "../ui/kit/behavior.js";
import { recentCommands, remember } from "./rank.js";
import { checkCatalog, paletteRows, type Chip, type Row } from "./rows.js";

const glyphs: Partial<Record<Row["symbol"], KitIcon>> = {
  general: "settings", agents: "agents", approvals: "shield", thread: "tasks", appearance: "sun",
  notifications: "bell", chat: "chat", lead: "chat", folder: "folder", projects: "projects", search: "search",
  next: "arrow", back: "back", refresh: "flows", inbox: "home", add: "plus", selected: "check",
  security: "shield", locked: "shield", close: "x", network: "server", nextUp: "board", terminal: "code", info: "list",
};
const roadmap: Record<string, RoadmapShortcutAction> = {
  "roadmap.new": "create", "roadmap.promote": "promote", "roadmap.layout": "toggle-layout", "roadmap.filter": "search",
};

function useCatalog(workspace: BrowserWorkspace, task: string | null, query: string) {
  const [saved, setSaved] = useState<{ workspace: BrowserWorkspace; data: CommandCatalog } | null>(null);
  const [error, setError] = useState("");
  const [revision, refresh] = useState(0);
  const retry = () => { setSaved(null); setError(""); refresh(n => n + 1); };
  useEffect(() => {
    const live = (event: Event) => {
      const type = (event as CustomEvent).detail?.event;
      if (type === "change" || type === "gone") retry();
    };
    window.addEventListener("so:live", live);
    window.addEventListener("pageshow", retry);
    return () => { window.removeEventListener("so:live", live); window.removeEventListener("pageshow", retry); };
  }, []);
  useEffect(() => {
    if (workspace.sensitive) return;
    const controller = new AbortController();
    const params = new URLSearchParams({ context: workspace.view?.kind ?? "global" });
    if (task) params.set("task", task);
    if (query) params.set("q", query);
    const load = async () => {
      try {
        const response = await fetch("/engine/commands?" + params, { signal: controller.signal, cache: "no-cache", redirect: "error" });
        if (!response.ok) throw Error();
        const data = checkCatalog(await response.json() as CommandCatalog);
        if (controller.signal.aborted) return;
        setSaved({ workspace, data });
        setError("");
      } catch (problem) {
        if (controller.signal.aborted) return;
        setSaved(null);
        setError(problem instanceof Error && problem.message.startsWith("Update Toolroll") ? problem.message : "Couldn’t load commands.");
      }
    };
    const timer = query ? window.setTimeout(() => void load(), 80) : undefined;
    if (!query) void load();
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [workspace, task, query, revision]);
  return { catalog: saved?.workspace === workspace ? saved.data : null, error, retry };
}

export function SearchPanel({ workspace, onClose }: { workspace: BrowserWorkspace; onClose: () => void }) {
  const [query, setQuery] = useState("");
  const [chip, setChip] = useState<Chip | null>(null);
  const [accepted, setAccepted] = useState<string | null>(null);
  const [key, setKey] = useState<string | null>(null);
  const listId = useId();
  const list = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const view = workspace.view;
  const task = view?.kind === "task" ? view.id : view?.kind === "result" ? view.selected?.taskId ?? null : workspace.conversation?.taskId ?? null;
  const term = query.trim();
  const { catalog, error, retry } = useCatalog(workspace, task, chip?.kind === "object" ? chip.query : term);
  const storage = "toolroll.commands.v1:" + (catalog?.recentKey ?? "");
  const recent = useMemo(() => catalog ? recentCommands(storage) : [], [catalog, storage]);
  const matches = useMemo(() => paletteRows(workspace, catalog, recent, chip, query, task), [workspace, catalog, recent, chip, query, task]);
  const rows = accepted ? matches.filter(row => row.key === accepted) : matches;
  const selected = key ? rows.findIndex(row => row.key === key) : 0;
  const current = rows[selected];
  // Keep the same item selected when a later server match sorts ahead of it.
  useEffect(() => {
    if (!key && current && catalog) setKey(current.key);
  }, [key, current, catalog]);
  const pick = (value: Chip | null) => {
    setAccepted(null);
    setChip(value);
    setKey(null);
    setQuery("");
    input.current?.focus();
  };
  useEffect(() => {
    if (!chip) return;
    // The overlay traps Escape and Shift-Tab on document capture.
    const back = (event: KeyboardEvent) => {
      if (event.target !== input.current || event.isComposing || event.keyCode === 229) return;
      if (event.key !== "Escape" && !(event.key === "Tab" && event.shiftKey)) return;
      event.preventDefault();
      event.stopPropagation();
      if (accepted) setAccepted(null); else pick(null);
    };
    window.addEventListener("keydown", back, true);
    return () => window.removeEventListener("keydown", back, true);
  }, [chip, accepted]);
  useEffect(() => {
    list.current?.querySelector<HTMLElement>('[aria-selected="true"]')?.scrollIntoView({ block: "nearest" });
  }, [selected, key]);
  if (workspace.sensitive) return null;
  const go = (row?: Row) => {
    if (!row || row.disabled) return;
    if (row.noun) return pick({ kind: "object", key: row.key, title: row.title, query: term });
    const id = row.command?.id;
    if (!row.href && id) return pick({ kind: "verb", key: id, title: row.title, query: term });
    if (!row.href || !/^\/(?![\\/])/.test(row.href)) return;
    const recentId = id ?? (chip?.kind === "verb" ? chip.key : null);
    if (recentId && !row.command?.protected && catalog) remember(storage, recentId);
    if (id && roadmap[id] && (view?.kind === "roadmap" || view?.kind === "roadmap-item")) {
      onClose();
      window.dispatchEvent(new CustomEvent(ROADMAP_KEY_EVENT, { detail: { action: roadmap[id] } }));
    } else if (id === "nav.back" || id === "nav.forward") {
      onClose();
      if (id === "nav.back") window.history.back(); else window.history.forward();
    } else {
      window.location.assign(row.href);
    }
  };
  return <>
    <div className="so-cmdk-h"><KIcon name="search" />
      <label className="k-sr" htmlFor={listId + "-q"}>Search or type a command</label>
      <KInput ref={input} id={listId + "-q"} className="so-cmdk-in" type="search" autoFocus autoComplete="off" spellCheck={false}
        placeholder={chip ? chip.kind === "verb" ? "Choose or type" : "Choose an action" : "Search or type a command"}
        role="combobox" aria-expanded="true" aria-controls={listId} aria-activedescendant={current ? listId + selected : undefined}
        value={accepted ? "" : query} maxLength={200} onChange={event => { setAccepted(null); setQuery(event.target.value); setKey(null); }} onKeyDown={event => {
          if (event.nativeEvent.isComposing || event.keyCode === 229) return;
          if (event.key === "ArrowDown" || event.key === "ArrowUp") {
            event.preventDefault();
            if (rows.length) {
              const next = selected < 0 ? 0 : (selected + (event.key === "ArrowDown" ? 1 : rows.length - 1)) % rows.length;
              setKey(rows[next]!.key);
            }
          }
          if (event.key === "Backspace" && accepted) { event.preventDefault(); setAccepted(null); return; }
          if (event.key === "Tab" && !event.shiftKey && !accepted && chip && current?.href && !current.disabled) {
            event.preventDefault();
            setAccepted(current.key);
            return;
          }
          if (event.key === "Backspace" && !query && chip) { event.preventDefault(); pick(null); }
          if (event.key === "Enter" || (event.key === "Tab" && !event.shiftKey && current && !current.href)) {
            event.preventDefault();
            go(current);
          }
        }} />
      <KButton variant="ghost" sm={!isPhone()} iconOnly="x" label="Close" className="so-cmdk-x" data-k-close="" />
    </div>
    {chip && <div className="so-cmdk-h"><button type="button" className="k-btn k-btn-ghost" onClick={() => pick(null)}
      style={{ maxWidth: "100%", minWidth: 0 }} aria-label={"Remove " + chip.title}>
      <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{chip.title}</span><KIcon name="x" small /></button>
      {accepted && <button type="button" className="k-btn k-btn-ghost" style={{ minWidth: 0 }} onClick={() => setAccepted(null)}>
        <span style={{ overflow: "hidden", textOverflow: "ellipsis" }}>{rows[0]?.title ?? "Unavailable"}</span><KIcon name="x" small /></button>}</div>}
    <span className="k-sr" role="status">{chip?.title} {rows.length} results</span>
    {selected < 0 && rows.length > 0 && <div className="so-cmdk-none" role="status">That choice changed. Choose again.</div>}
    {error && <div className="so-cmdk-h" role="alert">{error}<KButton variant="ghost" label="Retry" onClick={retry} /></div>}
    <div className="so-cmdk-list" id={listId} role="listbox" aria-label="Results" ref={list}>
      {rows.map((row, i) => <a className="so-cmdk-i" role="option" key={row.key} id={listId + i}
        aria-selected={selected === i} aria-disabled={row.disabled} href={row.disabled ? undefined : row.href} tabIndex={-1}
        onMouseMove={() => setKey(row.key)} onClick={event => { event.preventDefault(); go(row); }}>
        <span className="so-cmdk-t"><KIcon name={glyphs[row.symbol] ?? "arrow"} small /><span style={{ overflowWrap: "anywhere", whiteSpace: "normal" }}>{row.title}</span></span>
        {!row.href && <KIcon name="arrow" small />}
        {row.sub && <span className="so-cmdk-s" style={{ whiteSpace: "normal", overflowWrap: "anywhere" }}>{row.sub}</span>}
      </a>)}
    </div>
    {!rows.length && !error && <p className="so-cmdk-none">{!catalog ? "Searching…" : accepted || chip?.kind === "object" && !query ? "No longer available" : "No matches"}</p>}
    <div className="so-cmdk-f"><span className="k-desk-only"><kbd className="so-kbd">↑</kbd><kbd className="so-kbd">↓</kbd> move</span>
      <span className="k-desk-only"><kbd className="so-kbd">↵</kbd> choose</span>
      <span className="k-grow" /><a className="k-link" href={term ? "/search?q=" + encodeURIComponent(term) : "/search"}>See all results</a></div>
  </>;
}
