/**
 * Embedded live terminal view for a Direct Chat session (Requirement 8).
 * Dynamically imported only when a person switches a Direct Chat to Terminal,
 * keeping xterm out of workspace first-paint bundles. Stays mounted while
 * hidden so switching back to Chat never closes or resets the terminal.
 */
import { useEffect, useRef, useState } from "react";
import { Terminal, type ITheme } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { Unicode11Addon } from "@xterm/addon-unicode11";
import { WebglAddon } from "@xterm/addon-webgl";
import { keyed, socketProtocols } from "./mutation-key.js";
import { TerminalSearch } from "./terminal-search.js";
import { KActs, KButton, KIcon, KOverlay } from "./ui/kit/index.js";

type Link = "connecting" | "live" | "ended" | "behind" | "signed-out" | "gone" | "offline" | "busy";
type ControlState = { role: "controller" | "observer"; controller: string | null; viewers: string[]; epoch: number };

const LINK_WORDS: Record<Link, string> = {
  connecting: "Connecting…",
  live: "Live",
  ended: "Ended",
  behind: "Catching up…",
  "signed-out": "Signed out. Sign in again to keep typing",
  gone: "This terminal is gone",
  offline: "Reconnecting…",
  busy: "Not reading input. What you type waits",
};

function resolvedTerminalTheme(): ITheme {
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
      background,
      foreground: read("foreground"),
      cursor: read("cursor"),
      cursorAccent: background,
      selectionBackground: read("selection"),
      black: ansi(0), red: ansi(1), green: ansi(2), yellow: ansi(3),
      blue: ansi(4), magenta: ansi(5), cyan: ansi(6), white: ansi(7),
      brightBlack: ansi(8), brightRed: ansi(9), brightGreen: ansi(10), brightYellow: ansi(11),
      brightBlue: ansi(12), brightMagenta: ansi(13), brightCyan: ansi(14), brightWhite: ansi(15),
    };
  } finally {
    sample.remove();
  }
}

function KeyBar({ sendRef }: { sendRef: { current: ((data: string) => void) | null } }) {
  const [ctrl, setCtrl] = useState(false);
  const key = (label: string, data: string) =>
    <KButton key={label} sm className="dc-term-key" label={label} onPointerDown={event => { event.preventDefault(); sendRef.current?.(data); }} />;
  const control = (letter: string) => {
    sendRef.current?.(String.fromCharCode(letter.toUpperCase().charCodeAt(0) - 64));
    setCtrl(false);
  };
  return (
    <div className="dc-term-keys" role="toolbar" aria-label="Terminal keys">
      {key("Esc", "\x1b")}
      {key("Tab", "\t")}
      <KButton sm className="dc-term-key" label="Ctrl" aria-pressed={ctrl} onPointerDown={event => { event.preventDefault(); setCtrl(on => !on); }} />
      {ctrl
        ? ["c", "d", "r", "l", "z"].map(letter =>
            <KButton key={letter} sm className="dc-term-key" label={`^${letter.toUpperCase()}`} onPointerDown={event => { event.preventDefault(); control(letter); }} />)
        : <>{key("↑", "\x1b[A")}{key("↓", "\x1b[B")}{key("←", "\x1b[D")}{key("→", "\x1b[C")}{key("/", "/")}{key("⏎", "\r")}</>}
    </div>
  );
}

export type DirectChatTerminalPaneProps = {
  terminalId: string;
  csrf: string;
  visible: boolean;
  onReturnToChat: () => void;
  onEnded: () => void;
};

export function DirectChatTerminalPane({ terminalId, csrf, visible, onReturnToChat, onEnded }: DirectChatTerminalPaneProps) {
  const box = useRef<HTMLDivElement>(null);
  const termRef = useRef<Terminal | null>(null);
  const refitRef = useRef<(() => void) | null>(null);
  const sendRef = useRef<((data: string) => void) | null>(null);
  const controlRef = useRef<{ take: () => void; release: () => void } | null>(null);
  const visibleRef = useRef(visible);
  visibleRef.current = visible;
  const onEndedRef = useRef(onEnded);
  onEndedRef.current = onEnded;

  const [link, setLink] = useState<Link>("connecting");
  const [control, setControl] = useState<ControlState | null>(null);
  const [search] = useState(() => new TerminalSearch());
  const [findOpen, setFindOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [count, setCount] = useState("0 / 0");
  const findField = useRef<HTMLInputElement>(null);

  const [endTrigger, setEndTrigger] = useState<HTMLElement | null>(null);
  const [ending, setEnding] = useState(false);
  const [endError, setEndError] = useState<string | null>(null);

  function closeFind() {
    setFindOpen(false);
    setQuery("");
    search.close();
  }

  function moveFind(step: number) {
    setCount(search.find(query, step));
    findField.current?.focus();
  }

  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const type = getComputedStyle(el);
    const term = new Terminal({
      fontFamily: type.fontFamily,
      fontSize: parseFloat(type.fontSize) || 12,
      cursorBlink: true,
      allowProposedApi: true,
      scrollback: 5000,
      macOptionIsMeta: true,
      theme: resolvedTerminalTheme(),
    });
    termRef.current = term;

    const scheme = window.matchMedia("(prefers-color-scheme: dark)");
    const retheme = () => { term.options.theme = resolvedTerminalTheme(); };
    scheme.addEventListener("change", retheme);
    const appearance = new MutationObserver(retheme);
    appearance.observe(document.documentElement, { attributeFilter: ["data-theme", "data-scheme"] });

    const fit = new FitAddon();
    term.loadAddon(fit);
    const unicode = new Unicode11Addon();
    term.loadAddon(unicode);
    term.unicode.activeVersion = "11";
    term.open(el);
    term.loadAddon(search);

    let webgl: WebglAddon | null = null;
    try {
      webgl = new WebglAddon();
      webgl.onContextLoss(() => { webgl?.dispose(); webgl = null; });
      term.loadAddon(webgl);
    } catch { webgl = null; }

    let socket: WebSocket | null = null;
    let stopped = false;
    let ended = false;
    let isController = true;
    let retry = 0;
    let timer: number | undefined;
    let busyTimer: number | undefined;

    const sendFrame = (frame: object) => {
      if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(frame));
    };
    const sendInput = (data: string) => {
      if (isController) sendFrame({ t: "in", d: data });
    };
    sendRef.current = sendInput;
    controlRef.current = {
      take: () => { sendFrame({ t: "take-control" }); term.focus(); },
      release: () => { sendFrame({ t: "release-control" }); },
    };

    const refit = () => {
      if (!visibleRef.current || el.offsetWidth === 0 || el.offsetHeight === 0) return;
      const size = parseFloat(getComputedStyle(el).fontSize) || 12;
      if (term.options.fontSize !== size) term.options.fontSize = size;
      try {
        const dims = fit.proposeDimensions();
        if (dims && dims.cols > 0 && dims.rows > 0) term.resize(dims.cols, dims.rows);
      } catch { return; }
      if (isController) sendFrame({ t: "resize", cols: term.cols, rows: term.rows });
    };
    refitRef.current = refit;

    const shortcut = (event: KeyboardEvent) => {
      if (!visibleRef.current) return;
      if (event.isComposing || event.altKey || event.key.toLowerCase() !== "f" ||
        !(event.metaKey || (event.ctrlKey && event.shiftKey)) || document.querySelector("[role=dialog],dialog[open]")) return;
      event.preventDefault();
      event.stopPropagation();
      setFindOpen(true);
      findField.current?.select();
    };
    window.addEventListener("keydown", shortcut, true);

    const connect = () => {
      setLink(retry === 0 ? "connecting" : "offline");
      setControl(null);
      const url = `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/term/${encodeURIComponent(terminalId)}/socket`;
      const ws = new WebSocket(url, socketProtocols());
      socket = ws;
      ws.binaryType = "arraybuffer";
      let firstFrame = true;
      ws.onmessage = event => {
        if (firstFrame) { term.reset(); firstFrame = false; }
        if (typeof event.data !== "string") {
          term.write(new Uint8Array(event.data as ArrayBuffer));
          return;
        }
        let msg: { t?: string; ended?: boolean; role?: "controller" | "observer"; controller?: string | null; viewers?: string[]; epoch?: number };
        try { msg = JSON.parse(event.data) as typeof msg; } catch { return; }
        if (msg.t === "hello") {
          retry = 0;
          ended = msg.ended === true;
          setLink(ended ? "ended" : "live");
          if (!ended) refit();
          else onEndedRef.current();
        } else if (msg.t === "control" && (msg.role === "controller" || msg.role === "observer")) {
          const next = { role: msg.role, controller: msg.controller ?? null, viewers: Array.isArray(msg.viewers) ? msg.viewers : [], epoch: msg.epoch ?? 0 };
          const becameController = !isController && next.role === "controller";
          isController = next.role === "controller";
          setControl(next);
          if (becameController && !ended) refit();
        } else if (msg.t === "exit") {
          ended = true;
          setLink("ended");
          onEndedRef.current();
        } else if (msg.t === "input-full") {
          setLink("busy");
          window.clearTimeout(busyTimer);
          busyTimer = window.setTimeout(() => { if (!ended) setLink("live"); }, 2500);
        }
      };
      ws.onclose = event => {
        if (socket === ws) socket = null;
        if (stopped) return;
        if (event.code === 4401) { setLink("signed-out"); return; }
        if (event.code === 4404) { setLink("gone"); onEndedRef.current(); return; }
        if (ended) { setLink("ended"); return; }
        setLink(event.code === 4008 ? "behind" : "offline");
        retry += 1;
        timer = window.setTimeout(connect, Math.min(8000, 250 * 2 ** Math.min(retry, 5)));
      };
    };

    const typed = term.onData(sendInput);
    const observer = new ResizeObserver(() => refit());
    observer.observe(el);
    const viewport = window.visualViewport;
    viewport?.addEventListener("resize", refit);
    connect();
    if (visibleRef.current) term.focus();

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
      termRef.current = null;
      refitRef.current = null;
      sendRef.current = null;
      controlRef.current = null;
    };
  }, [terminalId, search]);

  useEffect(() => {
    if (!visible) return;
    const frame = requestAnimationFrame(() => {
      refitRef.current?.();
      termRef.current?.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, [visible]);

  async function endTerminal() {
    if (ending) return;
    setEnding(true);
    setEndError(null);
    try {
      const response = await fetch(`/term/${encodeURIComponent(terminalId)}/close`, {
        method: "POST",
        headers: keyed({ accept: "application/json" }),
        credentials: "same-origin",
        body: new URLSearchParams({ csrf }),
      });
      const data = await response.json().catch(() => ({})) as { ok?: boolean; error?: string };
      if (!response.ok || !data.ok) {
        setEndError(data.error ?? "Couldn't end this terminal. Try again.");
        setEnding(false);
        return;
      }
      setEndTrigger(null);
      setEnding(false);
      onEnded();
      onReturnToChat();
    } catch {
      setEndError("The console didn't answer. Try again.");
      setEnding(false);
    }
  }

  return (
    <section className="dc-term" hidden={!visible} aria-label="Chat terminal" data-direct-chat-terminal={terminalId} data-terminal-link={link}>
      <div className="dc-term-bar">
        <div className="dc-term-meta">
          <span data-direct-chat-terminal-status="">{LINK_WORDS[link]}</span>
          {control?.role === "observer" && (
            <>
              <span>· {control.controller ? `${control.controller} is typing` : "Observing"}</span>
              <KButton variant="ghost" sm label="Take control" onClick={() => controlRef.current?.take()} />
            </>
          )}
        </div>
        <div className="dc-term-actions">
          {!findOpen && <KButton variant="ghost" sm label="Find" onClick={() => setFindOpen(true)} />}
          {link !== "ended" && link !== "gone" && (
            <KButton
              variant="ghost"
              sm
              label="End terminal"
              aria-haspopup="dialog"
              data-direct-chat-end-terminal=""
              onClick={event => setEndTrigger(event.currentTarget)}
            />
          )}
          {(link === "ended" || link === "gone") && (
            <KButton variant="ghost" sm label="Back to Chat" onClick={onReturnToChat} />
          )}
        </div>
      </div>

      {findOpen && (
        <div className="dc-term-find" role="search" onKeyDown={e => {
          if (e.nativeEvent.isComposing) return;
          if (e.key === "Escape") { e.preventDefault(); closeFind(); }
          if (e.key === "Enter" && e.target === findField.current) { e.preventDefault(); moveFind(e.shiftKey ? -1 : 1); }
        }}>
          <input
            className="k-input"
            ref={findField}
            autoFocus
            aria-label="Find in terminal"
            value={query}
            onChange={e => { setQuery(e.target.value); setCount(search.find(e.target.value)); }}
          />
          <span role="status">{count}</span>
          <KButton variant="ghost" sm label="Previous" onClick={() => moveFind(-1)} />
          <KButton variant="ghost" sm label="Next" onClick={() => moveFind(1)} />
          <KButton variant="ghost" sm label="Done" onClick={closeFind} />
        </div>
      )}

      <div
        className="dc-term-screen"
        ref={box}
        data-direct-chat-terminal-screen=""
        onKeyDown={e => {
          if (!(e.metaKey && e.key.toLowerCase() === "f")) e.stopPropagation();
        }}
      />

      <KeyBar sendRef={sendRef} />

      {endTrigger !== null && (
        <KOverlay
          kind="popover"
          title="End this terminal?"
          trigger={endTrigger}
          onClose={() => { setEndTrigger(null); setEndError(null); }}
        >
          <p className="k-pop-terms">Claude stops running in the terminal. Your chat history and changes stay.</p>
          {endError !== null && <p className="k-notice" role="alert"><KIcon name="alert" small /><span>{endError}</span></p>}
          <KActs>
            <KButton variant="danger" label="End terminal" busy={ending ? "Ending…" : false} onClick={() => void endTerminal()} />
            <KButton variant="ghost" label="Cancel" data-k-close="" />
          </KActs>
        </KOverlay>
      )}
    </section>
  );
}
