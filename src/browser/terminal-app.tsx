import { followAppearance } from "./appearance.js";
/**
 * Terminals (docs/plans/live-terminal.md; on the kit since UI revamp wave B): this operator's terminals, one real
 * terminal at a time, streamed over a WebSocket. Its own small page and bundle, so the workspace never carries xterm;
 * it reaches back to Agents (/agents/terminals leads here). Starting one is step-up: the password unless Passwordless.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { Terminal, type ITheme } from "@xterm/xterm";
import { TerminalSearch } from "./terminal-search.js";
import { FitAddon } from "@xterm/addon-fit";
import { Unicode11Addon } from "@xterm/addon-unicode11";
import { WebglAddon } from "@xterm/addon-webgl";
import "@xterm/xterm/css/xterm.css";
import "../design/tokens.css";
import "../design/kit.css";
import "./terminal.css";
import { termsOf } from "../design/kit.js";
import { installKitBehavior, KActs, KApprove, KButton, KChip, KEmpty, KField, KIcon, KLinkButton, KNote, KOverlay, KRadios, KSelect } from "./ui/kit/index.js";
import { keyed, socketProtocols } from "./mutation-key.js";

type Program = "claude" | "codex" | "antigravity" | "shell";
type Session = { id: string; repo: string; project: string; program: Program; branch: string; startedAt: string; endedAt: string | null; exit: { code: number | null; signal: number | null } | null; task: string | null; run: number | null };
type State = { available: boolean; problem: string | null; sessions: Session[]; projects: { path: string; name: string }[]; programs: Program[] };
type Link = "connecting" | "live" | "ended" | "behind" | "signed-out" | "gone" | "offline" | "busy";
type ControlState = { role: "controller" | "observer"; controller: string | null; viewers: string[]; epoch: number };
type TaskTarget = { task: string; run: number; program: Program };

const INITIAL_TARGET: TaskTarget | null = (() => {
  const q = new URLSearchParams(location.search);
  const task = q.get("task")?.trim() ?? "";
  const runRaw = q.get("run")?.trim() ?? "";
  if (task === "" || task.length > 200 || !/^[1-9][0-9]{0,14}$/.test(runRaw)) return null;
  const progRaw = q.get("program")?.trim() ?? "";
  const program: Program = progRaw === "claude" || progRaw === "codex" || progRaw === "antigravity" || progRaw === "shell" ? progRaw : "claude";
  return { task, run: Number(runRaw), program };
})();

const PROGRAM_WORDS: Record<Program, string> = { claude: "Claude Code", codex: "Codex", antigravity: "Gemini", shell: "Shell" };
const PROGRAM_TEXT: Record<Program, string> = { claude: "An agent you drive by hand", codex: "An agent you drive by hand", antigravity: "Gemini models via Antigravity", shell: "A plain terminal" };
const LINK_WORDS: Record<Link, string> = {
  connecting: "Connecting…", live: "Live", ended: "Ended", behind: "Catching up…",
  "signed-out": "Signed out. Sign in again to keep typing", gone: "This terminal is gone", offline: "Reconnecting…",
  busy: "Not reading input. What you type waits",
};

const boot = document.getElementById("so-term-boot");
const CSRF = boot?.dataset["csrf"] ?? "";
// The page names a terminal to open (/term/<id>), or nothing (an empty attribute).
followAppearance(CSRF);
const INITIAL = boot?.dataset["session"] || null;
/** Passwordless (docs/plans/passwordless.md): starting a terminal takes no password; the server proves the session. */
const PASSWORDLESS = boot?.dataset["passwordless"] === "1";
const FACTS = { passwordless: PASSWORDLESS, remembered: false };

async function readState(): Promise<State | null> {
  const response = await fetch("/term/state", { headers: { accept: "application/json" }, credentials: "same-origin" });
  if (response.status === 401) { location.href = `/login?next=${encodeURIComponent(location.pathname)}`; return null; }
  return response.ok ? await response.json() as State : null;
}

async function post(path: string, fields: Record<string, string>): Promise<{ ok: boolean; id?: string; error?: string }> {
  try {
    const response = await fetch(path, { method: "POST", headers: keyed({ accept: "application/json" }), credentials: "same-origin", body: new URLSearchParams({ csrf: CSRF, ...fields }) });
    return await response.json() as { ok: boolean; id?: string; error?: string };
  } catch { return { ok: false, error: "The console didn't answer. Nothing changed; try again." }; }
}

/** The terminal's colours, from the design tokens of the theme in use (light or dark). */
function themeOf(): ITheme {
  // xterm needs resolved colors, including when a theme uses light-dark().
  const sample = document.createElement("span");
  sample.hidden = true;
  document.body.append(sample);
  const read = (role: string) => {
    sample.style.color = `var(--tr-terminal-${role})`;
    return getComputedStyle(sample).color;
  };
  const ansi = (index: number) => read(`ansi-${index}`);
  try {
    const background = read("background");
    return {
      background, foreground: read("foreground"), cursor: read("cursor"), cursorAccent: background,
      selectionBackground: read("selection"),
      black: ansi(0), red: ansi(1), green: ansi(2), yellow: ansi(3),
      blue: ansi(4), magenta: ansi(5), cyan: ansi(6), white: ansi(7),
      brightBlack: ansi(8), brightRed: ansi(9), brightGreen: ansi(10), brightYellow: ansi(11),
      brightBlue: ansi(12), brightMagenta: ansi(13), brightCyan: ansi(14), brightWhite: ansi(15),
    };
  } finally { sample.remove(); }
}

/** One live terminal: xterm on a WebSocket, refitted to its box and to the phone's keyboard. */
function TerminalPane({ session, onLink, onControl, keys, controls }: {
  session: Session;
  onLink: (link: Link) => void;
  onControl: (control: ControlState | null) => void;
  keys: (send: (data: string) => void) => void;
  controls: (actions: { take: () => void; release: () => void }) => void;
}) {
  const box = useRef<HTMLDivElement>(null);
  const [search] = useState(() => new TerminalSearch());
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [count, setCount] = useState("0 / 0");
  const field = useRef<HTMLInputElement>(null);
  function close() { setOpen(false); setQuery(""); search.close(); }
  function move(step: number) { setCount(search.find(query, step)); field.current?.focus(); }
  useEffect(() => {
    const type = getComputedStyle(box.current!);
    const term = new Terminal({
      fontFamily: type.fontFamily, fontSize: parseFloat(type.fontSize),
      cursorBlink: true, allowProposedApi: true, scrollback: 5000, macOptionIsMeta: true, theme: themeOf(),
    });
    // The theme follows the system's light or dark, as the rest of the page does.
    const scheme = window.matchMedia("(prefers-color-scheme: dark)");
    const retheme = () => { term.options.theme = themeOf(); };
    scheme.addEventListener("change", retheme);
    const appearance = new MutationObserver(retheme);
    appearance.observe(document.documentElement, { attributeFilter: ["data-theme", "data-scheme"] });
    const fit = new FitAddon();
    term.loadAddon(fit);
    // Emoji and wide characters measured as current terminals measure them (Unicode 11 widths).
    const unicode = new Unicode11Addon();
    term.loadAddon(unicode);
    term.unicode.activeVersion = "11";
    term.open(box.current!);
    term.loadAddon(search);
    const shortcut = (event: KeyboardEvent) => {
      if (event.isComposing || event.altKey || event.key.toLowerCase() !== "f" ||
          !(event.metaKey || (event.ctrlKey && event.shiftKey)) || document.querySelector('[role=dialog],dialog[open]')) return;
      event.preventDefault();
      event.stopPropagation();
      setOpen(true);
      field.current?.select();
    };
    window.addEventListener("keydown", shortcut, true);
    // Drawn on the GPU where the browser allows it; a lost context (a backgrounded phone tab) falls back to the DOM.
    let webgl: WebglAddon | null = null;
    try {
      webgl = new WebglAddon();
      webgl.onContextLoss(() => { webgl?.dispose(); webgl = null; });
      term.loadAddon(webgl);
    } catch { webgl = null; }
    let socket: WebSocket | null = null;
    let stopped = false, ended = false, isController = true, retry = 0, timer: number | undefined, busyTimer: number | undefined;
    const send = (frame: object) => { if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(frame)); };
    const input = (data: string) => { if (isController) send({ t: "in", d: data }); };
    keys(input);
    const refit = () => {
      const size = parseFloat(type.fontSize);
      if (term.options.fontSize !== size) term.options.fontSize = size;
      try { fit.fit(); } catch { return; }
      if (isController) send({ t: "resize", cols: term.cols, rows: term.rows });
    };
    controls({
      take: () => { send({ t: "take-control" }); term.focus(); },
      release: () => { send({ t: "release-control" }); },
    });
    const connect = () => {
      onLink(retry === 0 ? "connecting" : "offline");
      onControl(null);
      const url = `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/term/${session.id}/socket`;
      const ws = new WebSocket(url, socketProtocols());
      socket = ws;
      ws.binaryType = "arraybuffer";
      let firstFrame = true;
      ws.onmessage = event => {
        if (firstFrame) { term.reset(); firstFrame = false; }
        if (typeof event.data !== "string") { term.write(new Uint8Array(event.data as ArrayBuffer)); return; }
        let control: { t?: string; ended?: boolean; role?: "controller" | "observer"; controller?: string | null; viewers?: string[]; epoch?: number };
        try { control = JSON.parse(event.data) as typeof control; } catch { return; }
        if (control.t === "hello") { retry = 0; ended = control.ended === true; onLink(ended ? "ended" : "live"); if (!ended) refit(); }
        else if (control.t === "control" && (control.role === "controller" || control.role === "observer")) {
          const next = { role: control.role, controller: control.controller ?? null, viewers: Array.isArray(control.viewers) ? control.viewers : [], epoch: control.epoch ?? 0 };
          const becameController = !isController && next.role === "controller";
          isController = next.role === "controller";
          onControl(next);
          if (becameController && !ended) refit();
        }
        else if (control.t === "exit") { ended = true; onLink("ended"); }
        else if (control.t === "input-full") { onLink("busy"); window.clearTimeout(busyTimer); busyTimer = window.setTimeout(() => { if (!ended) onLink("live"); }, 2500); }
      };
      ws.onclose = event => {
        if (socket === ws) socket = null;
        if (stopped) return;
        if (event.code === 4401) return onLink("signed-out");
        if (event.code === 4404) return onLink("gone");
        if (ended) return onLink("ended");
        onLink(event.code === 4008 ? "behind" : "offline");
        retry += 1;
        timer = window.setTimeout(connect, Math.min(8000, 250 * 2 ** Math.min(retry, 5)));
      };
    };
    const typed = term.onData(input);
    const observer = new ResizeObserver(() => refit());
    observer.observe(box.current!);
    const viewport = window.visualViewport;
    viewport?.addEventListener("resize", refit);
    connect();
    term.focus();
    return () => {
      stopped = true;
      window.clearTimeout(timer);
      window.clearTimeout(busyTimer);
      appearance.disconnect();
      scheme.removeEventListener("change", retheme);
      observer.disconnect();
      viewport?.removeEventListener("resize", refit);
      window.removeEventListener("keydown", shortcut, true);
      typed.dispose();
      socket?.close(1000);
      term.dispose();
    };
  }, [session.id]);
  return <>
    {open ? <div className="term-find" role="search" onKeyDown={e => {
      if (e.nativeEvent.isComposing) return;
      if (e.key === "Escape") { e.preventDefault(); close(); }
      if (e.key === "Enter" && e.target === field.current) { e.preventDefault(); move(e.shiftKey ? -1 : 1); }
    }}>
      <input className="k-input" ref={field} autoFocus aria-label="Find in terminal" value={query} onChange={e => {
        setQuery(e.target.value); setCount(search.find(e.target.value));
      }} />
      <span role="status">{count}</span>
      <KButton variant="ghost" label="Previous" onClick={() => move(-1)} />
      <KButton variant="ghost" label="Next" onClick={() => move(1)} />
      <KButton variant="ghost" label="Done" onClick={close} />
    </div> : <div className="term-find"><KButton variant="ghost" sm label="Find" onClick={() => setOpen(true)} /></div>}
    <div className="term-screen" ref={box} />
  </>;
}

/** The keys a phone keyboard lacks and these programs need. Ctrl is sticky for the next key typed here. */
function KeyBar({ sendRef }: { sendRef: { current: ((data: string) => void) | null } }) {
  const [ctrl, setCtrl] = useState(false);
  // Pointer-down, not click: the terminal keeps the keyboard focus (and the phone keeps its keyboard up).
  const key = (label: string, data: string) =>
    <KButton key={label} sm className="term-key" label={label} onPointerDown={event => { event.preventDefault(); sendRef.current?.(data); }} />;
  const control = (letter: string) => { sendRef.current?.(String.fromCharCode(letter.toUpperCase().charCodeAt(0) - 64)); setCtrl(false); };
  return <div className="term-keys" role="toolbar" aria-label="Terminal keys">
    {key("Esc", "\x1b")}
    {key("Tab", "\t")}
    <KButton sm className="term-key" label="Ctrl" aria-pressed={ctrl} onPointerDown={event => { event.preventDefault(); setCtrl(on => !on); }} />
    {ctrl
      ? <>{["c", "d", "r", "l", "z"].map(letter => <KButton key={letter} sm className="term-key" label={`^${letter.toUpperCase()}`} onPointerDown={event => { event.preventDefault(); control(letter); }} />)}</>
      : <>{key("↑", "\x1b[A")}{key("↓", "\x1b[B")}{key("←", "\x1b[D")}{key("→", "\x1b[C")}{key("/", "/")}{key("⏎", "\r")}</>}
  </div>;
}

/** New terminal: either bound to a task's build (`target`) or a standalone project worktree, then Start (step-up). */
function NewSession({ state, target, onClearTarget, onStarted, onCancel }: {
  state: State;
  target: TaskTarget | null;
  onClearTarget: () => void;
  onStarted: (id: string) => void;
  onCancel: (() => void) | null;
}) {
  const [repo, setRepo] = useState(state.projects[0]?.path ?? "");
  const [program, setProgram] = useState<Program>(target?.program ?? state.programs[0] ?? "claude");
  if (target === null && state.projects.length === 0) return <div className="term-form"><KEmpty title="No projects yet." text="Add a project in the console first, then start a terminal in it." action={<KLinkButton sm href="/projects" label="Open Projects" />} /></div>;
  const project = state.projects.find(one => one.path === repo)?.name ?? "";
  // The approval covers exactly what was shown: the task build (or project) and program as they stand when Start is pressed.
  const start = async (password: string | null): Promise<string | null> => {
    const fields: Record<string, string> = target !== null
      ? { task: target.task, run: String(target.run), program, password: password ?? "" }
      : { repo, program, password: password ?? "" };
    const answer = await post("/term/start", fields);
    if (answer.ok && answer.id !== undefined) { onStarted(answer.id); return null; }
    return answer.error ?? "The terminal didn't start. Nothing changed.";
  };
  const summary = target !== null
    ? `${PROGRAM_WORDS[program]} · task ${target.task} (build #${target.run}) · separate copy${program === "shell" ? "" : " with task context"}`
    : `${PROGRAM_WORDS[program]} · ${project} · a fresh worktree on its own branch`;
  const terms = target !== null
    ? `${PROGRAM_WORDS[program]} on a separate copy of task ${target.task} (build #${target.run}).`
    : `${PROGRAM_WORDS[program]} in ${project}, a fresh worktree on its own branch.`;
  return <section className="term-form" aria-labelledby="term-new-title" data-term-new>
    <h2 id="term-new-title" className="k-sr">New terminal</h2>
    {target !== null
      ? <div className="k-field">
        <span className="k-label">Task build</span>
        <p className="term-terms"><a className="k-link" href={`/t/${encodeURIComponent(target.task)}`}>{target.task}</a> · build #{target.run} · <KButton variant="ghost" sm label="Use a project instead" onClick={onClearTarget} /></p>
      </div>
      : <KField label="Project">{ids => <KSelect id={ids.id} wide value={repo} onChange={event => setRepo(event.target.value)} items={state.projects.map(one => [one.path, one.name] as const)} />}</KField>}
    <div className="k-field term-radios"><span className="k-label">Program</span>
      <KRadios name="program" legend="Program" current={program} onChange={value => setProgram(value as Program)} items={state.programs.map(one => ({ value: one, label: PROGRAM_WORDS[one], text: PROGRAM_TEXT[one] }))} />
    </div>
    <p className="term-terms">{summary}</p>
    <KActs>
      <KApprove kind="step-up" facts={FACTS} label="Start terminal" terms={terms} onApprove={start} />
      {onCancel !== null && <KButton variant="ghost" label="Cancel" onClick={onCancel} />}
    </KActs>
    <KNote>{`${termsOf("step-up", FACTS)} A terminal can do anything you can on this computer. Your default branch is never touched.`}</KNote>
  </section>;
}

/** Close (a live terminal) or Remove (an ended one), each asked first in a popover; the outcome shows in place. */
function EndControl({ session, onDone }: { session: Session; onDone: () => Promise<void> }) {
  const [trigger, setTrigger] = useState<HTMLElement | null>(null);
  const [busy, setBusy] = useState(false);
  const [refusal, setRefusal] = useState<string | null>(null);
  const live = session.endedAt === null;
  const verb = live ? "close" : "remove";
  const act = async () => {
    setBusy(true); setRefusal(null);
    const answer = await post(`/term/${session.id}/${verb}`, {});
    setBusy(false);
    if (!answer.ok) { setRefusal(answer.error ?? "That didn't work. Nothing changed."); return; }
    setTrigger(null);
    await onDone();
  };
  return <>
    <KButton variant="ghost" sm label={live ? "Close" : "Remove"} aria-haspopup="dialog" onClick={event => setTrigger(event.currentTarget)} data-term-end={verb} />
    {trigger !== null && <KOverlay kind="popover" title={live ? "Close this terminal?" : "Remove this terminal?"} trigger={trigger} onClose={() => { setTrigger(null); setRefusal(null); }}>
      <p className="k-pop-terms">{live ? "Everything running in it stops. Its branch stays." : "Its worktree is removed. Its branch stays."}</p>
      {refusal !== null && <p className="k-notice" role="alert"><KIcon name="alert" small /><span>{refusal}</span></p>}
      <KActs><KButton variant="danger" label={live ? "Close terminal" : "Remove terminal"} busy={busy ? (live ? "Closing…" : "Removing…") : false} onClick={() => { void act(); }} /><KButton variant="ghost" label="Cancel" data-k-close="" /></KActs>
    </KOverlay>}
  </>;
}

function App() {
  const [state, setState] = useState<State | null>(null);
  const [selected, setSelected] = useState<string | null>(INITIAL);
  const [target, setTarget] = useState<TaskTarget | null>(INITIAL === null ? INITIAL_TARGET : null);
  const [creating, setCreating] = useState(INITIAL === null && INITIAL_TARGET !== null);
  const [listing, setListing] = useState(INITIAL === null && INITIAL_TARGET === null);
  const [link, setLink] = useState<Link>("connecting");
  const [control, setControl] = useState<ControlState | null>(null);
  const [confirmTakeover, setConfirmTakeover] = useState(false);
  const targetApplied = useRef(false);
  const sendRef = useRef<((data: string) => void) | null>(null);
  const controlRef = useRef<{ take: () => void; release: () => void } | null>(null);
  const refresh = useCallback(async () => { const next = await readState(); if (next !== null) setState(next); }, []);
  useEffect(() => { void refresh(); const timer = window.setInterval(() => { void refresh(); }, 5000); return () => window.clearInterval(timer); }, [refresh]);
  useEffect(() => {
    if (state === null) return;
    if (target !== null && !targetApplied.current) {
      targetApplied.current = true;
      const existing = state.sessions.find(one => one.endedAt === null && one.task === target.task && one.run === target.run && one.program === target.program)
        ?? state.sessions.find(one => one.endedAt === null && one.task === target.task && one.run === target.run);
      if (existing !== undefined) {
        setSelected(existing.id);
        setCreating(false);
        setListing(false);
        setTarget(null);
        return;
      }
      setCreating(true);
      setListing(false);
      return;
    }
    if (selected !== null && !state.sessions.some(one => one.id === selected)) setSelected(state.sessions[0]?.id ?? null);
    if (selected === null && state.sessions.length > 0 && !creating) setSelected(state.sessions[0]!.id);
  }, [state, selected, creating, target]);
  useEffect(() => {
    if (target !== null && selected === null) return;
    const path = selected === null ? "/term" : `/term/${selected}`;
    if (location.pathname !== path || location.search !== "") history.replaceState(null, "", path);
  }, [selected, target]);
  useEffect(() => { if (link === "ended") void refresh(); }, [link, refresh]);
  useEffect(() => { setConfirmTakeover(false); }, [selected, control?.controller, control?.role]);

  if (state === null) return <div className="term-app term-app--loading"><p className="k-note">Loading…</p></div>;
  const current = state.sessions.find(one => one.id === selected) ?? null;
  const running = state.sessions.filter(one => one.endedAt === null).length;
  const choose = (id: string) => { setSelected(id); setCreating(false); setListing(false); setTarget(null); };
  const newOne = () => { setTarget(null); setCreating(true); setListing(false); };
  // On a phone, one thing at a time: the list, a terminal, or the new-terminal form.
  const phonePane = creating || (!listing && current !== null);

  const list = <nav className="term-list" aria-label="Terminals">
    {state.sessions.length === 0 ? <p className="term-none">No terminals yet.</p> : null}
    {state.sessions.map(one => <a key={one.id} href={`/term/${one.id}`} className="term-item" aria-current={one.id === selected && !creating ? "true" : undefined}
      onClick={event => { event.preventDefault(); choose(one.id); }}>
      <span className="term-item-t">{PROGRAM_WORDS[one.program]} · {one.project}</span>
      <span className="term-item-m">{one.endedAt === null ? <KChip word="Live" tone="live" /> : <KChip word="Ended" />}<span className="k-mono">{one.branch}</span></span>
    </a>)}
  </nav>;

  const header = <header className="term-tb">
    {phonePane
      ? <KButton className="k-phone-only" variant="ghost" iconOnly="back" label="All terminals" onClick={() => { setCreating(false); setListing(true); }} />
      : <a className="k-btn k-btn-ghost k-btn-icon k-phone-only" href="/agents" aria-label="Agents" title="Agents"><KIcon name="back" /></a>}
    <a className="term-back k-desk-only" href="/agents"><KIcon name="back" small />Agents</a>
    <h1>Terminals</h1>
    <span className="term-ctx">{running} running · up to 8</span>
    <span className="k-grow" />
    {state.available && !creating && <KButton variant="primary" sm lead="plus" label="New terminal" onClick={newOne} />}
  </header>;

  let pane;
  if (!state.available) pane = <div className="term-form"><KEmpty title="Terminals aren't available." text={state.problem ?? "This install can't run terminals."} /></div>;
  else if (creating || current === null) pane = <NewSession state={state} target={target} onClearTarget={() => setTarget(null)} onCancel={current === null && state.sessions.length === 0 ? null : () => { setCreating(false); setTarget(null); }} onStarted={id => { setCreating(false); setTarget(null); setSelected(id); setListing(false); void refresh(); }} />;
  else pane = <section className="term-pane" aria-label={`${PROGRAM_WORDS[current.program]} terminal`}>
    <header className="term-ph">
      <div><b>{PROGRAM_WORDS[current.program]} · {current.project}</b>
        <span className="term-ph-m">{current.task !== null && <><a className="k-link" href={`/t/${encodeURIComponent(current.task)}`}>{current.task}</a> · </>}<span className="k-mono">{current.branch}</span> · started {new Date(current.startedAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}</span></div>
      {current.endedAt === null && control !== null && (control.role === "observer"
        ? <span className="term-link" role="status">
            {control.controller ? `Observing · ${control.controller} controlling` : "Observing · Idle"}
            {" "}
            {confirmTakeover && control.controller !== null
              ? <>
                  <KButton sm variant="primary" label={`Confirm takeover from ${control.controller}`} onClick={() => { setConfirmTakeover(false); controlRef.current?.take(); }} />
                  {" "}
                  <KButton sm variant="ghost" label="Cancel" onClick={() => setConfirmTakeover(false)} />
                </>
              : <KButton sm variant="primary" label="Take control" onClick={() => {
                  if (control.controller !== null) setConfirmTakeover(true);
                  else controlRef.current?.take();
                }} />}
          </span>
        : control.viewers.length > 1
          ? <span className="term-link term-link--live" role="status">
              Controlling · {control.viewers.length - 1} observing{" "}
              <KButton sm variant="ghost" label="Release" onClick={() => controlRef.current?.release()} />
            </span>
          : null)}
      <span className={`term-link term-link--${link}`} role="status">{LINK_WORDS[link]}</span>
      <EndControl key={current.id} session={current} onDone={refresh} />
    </header>
    <TerminalPane key={current.id} session={current} onLink={setLink} onControl={setControl} keys={send => { sendRef.current = send; }} controls={actions => { controlRef.current = actions; }} />
    {current.endedAt === null ? <KeyBar sendRef={sendRef} /> : <KNote>Ended. Its branch stays; Remove takes it off this list.</KNote>}
  </section>;

  return <div className={`term-app${phonePane ? " term-app--pane" : ""}`} data-kit-page>
    {header}
    <div className="term-grid">
      <aside className="term-side">{list}</aside>
      <main className="term-main">{pane}</main>
    </div>
  </div>;
}

// The kit's delegated behaviour (Close buttons, Escape, the keyboard on a phone), as the workspace installs it.
installKitBehavior();
createRoot(document.getElementById("so-term")!).render(<App />);
