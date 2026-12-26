/**
 * Shared Browser Drawer & Panel (`browser.v1`, ADR 0007).
 *
 * Dark-mode design token UI (no warning colour, DESIGN.md):
 * - Live viewport screenshot with normalized click-to-interact & wheel coordinate forwarding.
 * - URL navigation bar (Open / Go / Back / Forward / Reload / Close).
 * - Explicit `Take over` / `Hand back to agent` toggle using `!important` Tailwind border utilities so
 *   `[data-view]` preflight never strips button chrome.
 * - `1Password fill` popover listing domain-matched item titles & vaults ONLY (1-click zero-leak fill
 *   directly into the focused CDP page field via POST /api/browser/fill — zero raw secrets in client state).
 */
import * as DialogPrimitive from "@radix-ui/react-dialog";
import React, { useCallback, useContext, useEffect, useRef, useState } from "react";
import { keyed } from "../mutation-key.js";
import { cn } from "../ui/index.js";
import { FormToken } from "../ui/post-form.js";

type SharedBrowserSession = {
  id: string;
  profile: string;
  url: string;
  origin: string;
  title: string;
  width: number;
  height: number;
  takeover: boolean;
  takeoverReason: string | null;
  updatedAt: string;
};

type SharedBrowserProfile = {
  id: string;
  label: string;
  allowedOrigins: string[];
  activeSession: SharedBrowserSession | null;
};

export type SharedBrowserState = {
  profiles: SharedBrowserProfile[];
  activeSession: SharedBrowserSession | null;
  takeoverOwner: "human" | "agent" | null;
  onePasswordAvailable: boolean;
  latestFrame: {
    url: string;
    mime: string;
    width: number;
    height: number;
    updatedAt: string;
  } | null;
};

type SharedBrowserCredentialItem = {
  id: string;
  title: string;
  vault: string;
  domains: string[];
  hasOtp: boolean;
};

type SharedBrowserCredentialsResponse = {
  sessionId: string | null;
  origin: string;
  available: boolean;
  items: SharedBrowserCredentialItem[];
};

const BTN_BASE =
  "inline-flex h-8 items-center justify-center gap-1.5 rounded-md !border !border-[var(--tr-input-line)] !bg-[var(--tr-surface-raised)] px-3 text-[12px] font-medium text-foreground transition-colors hover:!border-[var(--tr-field-line)] hover:!bg-[var(--tr-surface-field)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--tr-tint-action)] disabled:opacity-50";

const BTN_SIGNAL =
  "inline-flex h-8 items-center justify-center gap-1.5 rounded-md !border !border-[var(--tr-tint-action)] !bg-[var(--tr-tint-action)] px-3 text-[12px] font-medium !text-[var(--tr-tint-on-action)] transition-opacity hover:opacity-90 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--tr-tint-action)] disabled:opacity-50";

const BTN_DANGER =
  "inline-flex h-8 items-center justify-center gap-1.5 rounded-md !border !border-[var(--tr-danger)]/40 !bg-[var(--tr-danger-soft)] px-3 text-[12px] font-medium !text-[var(--tr-danger)] transition-colors hover:!border-[var(--tr-danger)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--tr-danger)] disabled:opacity-50";

const INPUT_CLS =
  "h-8 min-w-0 flex-1 rounded-md !border !border-[var(--tr-input-line)] !bg-[var(--tr-surface-cell)] px-2.5 text-[12.5px] text-foreground placeholder:text-muted-foreground focus:outline-none focus:!border-[var(--tr-tint-action)]";

const POLL_MS = 2_500;

/** Where the page's picture sits: it keeps its shape, so the panel can be wider or taller than it. */
function pictureRect(viewport: HTMLElement): { left: number; top: number; width: number; height: number } {
  const picture = viewport.querySelector<HTMLImageElement>("[data-shared-browser-frame]");
  const box = viewport.getBoundingClientRect();
  if (!picture?.naturalWidth || !picture.naturalHeight) return box;
  const scale = Math.min(box.width / picture.naturalWidth, box.height / picture.naturalHeight);
  const width = picture.naturalWidth * scale, height = picture.naturalHeight * scale;
  return { left: box.left + (box.width - width) / 2, top: box.top + (box.height - height) / 2, width, height };
}

export function SharedBrowserPanel({
  onClose,
  initialState,
}: {
  onClose?: () => void;
  initialState?: SharedBrowserState;
}): React.ReactElement {
  const csrf = useContext(FormToken);
  const [state, setState] = useState<SharedBrowserState | null>(initialState ?? null);
  const [loading, setLoading] = useState<boolean>(initialState === undefined);
  const [busy, setBusy] = useState<string | null>(null);
  const [profile, setProfile] = useState<string>(initialState?.activeSession?.profile ?? "default");
  const [urlInput, setUrlInput] = useState<string>(initialState?.activeSession?.url ?? "");
  const [typeInput, setTypeInput] = useState<string>("");
  const [secureInput, setSecureInput] = useState<boolean>(false);
  const [frameTick, setFrameTick] = useState<number>(1);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  // 1Password popover state (metadata only — never holds secret bytes)
  const [opOpen, setOpOpen] = useState<boolean>(false);
  const [opLoading, setOpLoading] = useState<boolean>(false);
  const [opData, setOpData] = useState<SharedBrowserCredentialsResponse | null>(null);

  const viewportRef = useRef<HTMLDivElement | null>(null);
  const activeSession = state?.activeSession ?? null;

  const postJson = useCallback(
    async <T,>(path: string, payload: Record<string, unknown>): Promise<{ ok: boolean; status: number; data: T & { error?: string } }> => {
      const response = await fetch(path, {
        method: "POST",
        credentials: "same-origin",
        headers: keyed({
          "content-type": "application/json",
          accept: "application/json",
          ...(csrf ? { "x-csrf-token": csrf } : {}),
        }),
        body: JSON.stringify({ ...payload, ...(csrf ? { csrf } : {}) }),
      });
      const data = (await response.json().catch(() => ({}))) as T & { error?: string };
      return { ok: response.ok, status: response.status, data };
    },
    [csrf],
  );

  const refreshState = useCallback(async (silent = false) => {
    if (!silent) setLoading(true);
    try {
      const response = await fetch("/api/browser/state", {
        method: "GET",
        credentials: "same-origin",
        cache: "no-store",
        headers: { accept: "application/json" },
      });
      if (!response.ok) {
        if (!silent) setError("Could not read shared browser state.");
        return;
      }
      const next = (await response.json()) as SharedBrowserState;
      setState(next);
      if (next.activeSession) {
        setProfile(next.activeSession.profile);
        setUrlInput(prev => (prev === "" ? next.activeSession!.url : prev));
        setFrameTick(t => t + 1);
      }
      if (!silent) setError(null);
    } catch {
      if (!silent) setError("Could not reach shared browser.");
    } finally {
      if (!silent) setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (initialState === undefined) {
      void refreshState(false);
    }
  }, [initialState, refreshState]);

  useEffect(() => {
    if (!activeSession) return;
    const timer = window.setInterval(() => {
      void refreshState(true);
    }, POLL_MS);
    return () => window.clearInterval(timer);
  }, [activeSession, refreshState]);

  const handleOpenUrl = async (event: React.FormEvent): Promise<void> => {
    event.preventDefault();
    const target = urlInput.trim();
    if (!target) return;
    setBusy("open");
    setError(null);
    setStatusMessage(null);
    try {
      const res = await postJson<{ session?: SharedBrowserSession }>("/api/browser/open", {
        profile,
        url: target,
        takeover: true,
      });
      if (!res.ok || !res.data.session) {
        setError(res.data.error ?? "Could not open URL.");
        return;
      }
      setUrlInput(res.data.session.url);
      setStatusMessage("Opened page in shared browser.");
      await refreshState(true);
    } catch {
      setError("Could not open URL.");
    } finally {
      setBusy(null);
    }
  };

  const handleToggleTakeover = async (): Promise<void> => {
    if (!activeSession) return;
    const nextActive = !activeSession.takeover;
    setBusy("takeover");
    setError(null);
    setStatusMessage(null);
    try {
      const res = await postJson<{ session?: SharedBrowserSession }>("/api/browser/takeover", {
        session: activeSession.id,
        active: nextActive,
        ...(nextActive ? { reason: "Human took over from Web" } : {}),
      });
      if (!res.ok || !res.data.session) {
        setError(res.data.error ?? "Could not update takeover state.");
        return;
      }
      setStatusMessage(nextActive ? "You have control. Agents are paused on this browser." : "Handed back to agent.");
      if (!nextActive) setOpOpen(false);
      await refreshState(true);
    } catch {
      setError("Could not update takeover state.");
    } finally {
      setBusy(null);
    }
  };

  const sendInput = async (payload: Record<string, unknown>, label?: string): Promise<void> => {
    if (!activeSession) return;
    if (!activeSession.takeover) {
      setError("Take over the browser first before interacting.");
      return;
    }
    setBusy(label ?? "input");
    setError(null);
    try {
      const res = await postJson<{ session?: SharedBrowserSession }>("/api/browser/takeover", {
        session: activeSession.id,
        ...payload,
      });
      if (!res.ok) {
        setError(res.data.error ?? "Input failed.");
        return;
      }
      if (res.data.session) {
        setUrlInput(res.data.session.url);
      }
      setFrameTick(t => t + 1);
      await refreshState(true);
    } catch {
      setError("Input failed.");
    } finally {
      setBusy(null);
    }
  };

  const handleViewportClick = (event: React.MouseEvent<HTMLDivElement>): void => {
    if (!activeSession || !activeSession.takeover) return;
    const rect = pictureRect(event.currentTarget);
    if (rect.width <= 0 || rect.height <= 0) return;
    const x = Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width));
    const y = Math.min(1, Math.max(0, (event.clientY - rect.top) / rect.height));
    void sendInput({ kind: "click", x, y }, "click");
  };

  const handleViewportWheel = (event: React.WheelEvent<HTMLDivElement>): void => {
    if (!activeSession || !activeSession.takeover) return;
    const rect = pictureRect(event.currentTarget);
    const x = rect.width > 0 ? Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width)) : 0.5;
    const y = rect.height > 0 ? Math.min(1, Math.max(0, (event.clientY - rect.top) / rect.height)) : 0.5;
    void sendInput({ kind: "scroll", x, y, deltaY: Math.round(event.deltaY) }, "scroll");
  };

  const handleSendText = async (event: React.FormEvent): Promise<void> => {
    event.preventDefault();
    if (!typeInput) return;
    const textToSend = typeInput;
    setTypeInput("");
    await sendInput({ kind: "type", text: textToSend, secure: secureInput }, "type");
  };

  const handleOpenCredentials = async (): Promise<void> => {
    if (!activeSession) return;
    if (opOpen) {
      setOpOpen(false);
      return;
    }
    setOpOpen(true);
    setOpLoading(true);
    setError(null);
    try {
      const response = await fetch(`/api/browser/credentials?session=${encodeURIComponent(activeSession.id)}`, {
        method: "GET",
        credentials: "same-origin",
        cache: "no-store",
        headers: { accept: "application/json" },
      });
      if (!response.ok) {
        setError("Could not read matching 1Password items.");
        return;
      }
      const data = (await response.json()) as SharedBrowserCredentialsResponse;
      setOpData(data);
    } catch {
      setError("Could not read matching 1Password items.");
    } finally {
      setOpLoading(false);
    }
  };

  const handleFill = async (itemId: string, itemTitle: string, field: "username" | "password" | "otp"): Promise<void> => {
    if (!activeSession) return;
    setBusy(`fill:${itemId}:${field}`);
    setError(null);
    setStatusMessage(null);
    try {
      const res = await postJson<{ ok?: boolean; filled?: string; origin?: string }>("/api/browser/fill", {
        session: activeSession.id,
        itemId,
        field,
      });
      if (!res.ok || !res.data.ok) {
        setError(res.data.error ?? "1Password fill refused.");
        return;
      }
      setStatusMessage(`Filled ${field} from “${itemTitle}” directly in host browser (zero secret bytes exposed).`);
      setOpOpen(false);
      setFrameTick(t => t + 1);
    } catch {
      setError("1Password fill failed.");
    } finally {
      setBusy(null);
    }
  };

  const handleCloseSession = async (): Promise<void> => {
    if (!activeSession) return;
    setBusy("close");
    setError(null);
    setStatusMessage(null);
    try {
      const res = await postJson<{ closed?: boolean }>("/api/browser/close", { session: activeSession.id });
      if (!res.ok) {
        setError(res.data.error ?? "Could not close session.");
        return;
      }
      setOpOpen(false);
      setStatusMessage("Closed shared browser session.");
      await refreshState(true);
    } catch {
      setError("Could not close session.");
    } finally {
      setBusy(null);
    }
  };

  const frameSrc =
    activeSession !== null
      ? `/api/browser/frame?session=${encodeURIComponent(activeSession.id)}&t=${frameTick}`
      : null;

  return (
    <div
      className="flex h-full flex-col gap-3 text-foreground"
      data-shared-browser-panel=""
    >
      {/* Header bar */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--tr-separator)] pb-3">
        <div className="flex items-center gap-2.5">
          <h2 className="text-[15px] font-semibold tracking-tight text-foreground">Shared Browser</h2>
          {activeSession ? (
            <span
              data-shared-browser-owner={activeSession.takeover ? "human" : "agent"}
              className={cn(
                "inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-[11px] font-medium",
                activeSession.takeover
                  ? "bg-[var(--tr-tint-soft)] text-[var(--tr-tint-action)]"
                  : "bg-[var(--tr-surface-raised)] text-muted-foreground",
              )}
            >
              <span
                className={cn(
                  "h-1.5 w-1.5 rounded-full",
                  activeSession.takeover ? "bg-[var(--tr-tint-action)]" : "bg-[var(--tr-status-done)]",
                )}
              />
              {activeSession.takeover ? "Human control" : "Agent control"}
            </span>
          ) : (
            <span className="inline-flex items-center rounded-full bg-[var(--tr-surface-raised)] px-2.5 py-0.5 text-[11px] font-medium text-muted-foreground">
              Idle
            </span>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {activeSession && (
            <>
              <button
                type="button"
                data-shared-browser-takeover=""
                disabled={busy !== null}
                onClick={() => { void handleToggleTakeover(); }}
                className={activeSession.takeover ? BTN_SIGNAL : BTN_BASE}
              >
                {activeSession.takeover ? "Hand back to agent" : "Take over"}
              </button>

              <div className="relative">
                <button
                  type="button"
                  data-shared-browser-1p-trigger=""
                  disabled={busy !== null || !activeSession.takeover}
                  title={
                    activeSession.takeover
                      ? "List domain-matched 1Password logins (zero-leak host fill)"
                      : "Take over the browser first to use 1Password fill"
                  }
                  onClick={() => { void handleOpenCredentials(); }}
                  className={BTN_BASE}
                >
                  1Password fill
                </button>

                {opOpen && (
                  <div
                    role="dialog"
                    aria-label="1Password fill"
                    data-shared-browser-1p-popover=""
                    className="absolute right-0 top-10 z-30 w-80 rounded-lg !border !border-[var(--tr-separator)] !bg-[var(--tr-surface-cell)] p-3 shadow-xl"
                  >
                    <div className="mb-2 flex items-center justify-between gap-2">
                      <span className="text-[12px] font-semibold text-foreground">1Password · Zero-leak fill</span>
                      <button
                        type="button"
                        onClick={() => setOpOpen(false)}
                        className="rounded px-1.5 py-0.5 text-[11px] text-muted-foreground hover:text-foreground"
                      >
                        Close
                      </button>
                    </div>
                    {opLoading ? (
                      <p className="text-[12px] text-muted-foreground">Checking domain-matched items…</p>
                    ) : !opData || !opData.available ? (
                      <p className="text-[12px] text-muted-foreground">
                        1Password CLI (<code>op</code>) is not available on this host.
                      </p>
                    ) : opData.items.length === 0 ? (
                      <p className="text-[12px] text-muted-foreground">
                        No 1Password logins match <code className="text-foreground">{opData.origin || "this page"}</code>.
                      </p>
                    ) : (
                      <div className="flex flex-col gap-2">
                        <p className="text-[11px] text-muted-foreground">
                          Matched origin: <code className="text-foreground">{opData.origin}</code>. Focus the page field first, then click fill.
                        </p>
                        <ul className="flex max-h-60 flex-col gap-2 overflow-y-auto" data-shared-browser-1p-list="">
                          {opData.items.map(item => (
                            <li
                              key={item.id}
                              data-1p-item-id={item.id}
                              className="rounded-md !border !border-[var(--tr-separator)] !bg-[var(--tr-surface-raised)] p-2"
                            >
                              <div className="flex items-center justify-between gap-2">
                                <span className="truncate text-[12.5px] font-medium text-foreground">{item.title}</span>
                                <span className="shrink-0 text-[10.5px] text-muted-foreground">{item.vault}</span>
                              </div>
                              <div className="mt-2 flex flex-wrap gap-1.5">
                                <button
                                  type="button"
                                  data-1p-fill={`${item.id}:username`}
                                  disabled={busy !== null}
                                  onClick={() => { void handleFill(item.id, item.title, "username"); }}
                                  className={BTN_BASE}
                                >
                                  Username
                                </button>
                                <button
                                  type="button"
                                  data-1p-fill={`${item.id}:password`}
                                  disabled={busy !== null}
                                  onClick={() => { void handleFill(item.id, item.title, "password"); }}
                                  className={BTN_SIGNAL}
                                >
                                  Password
                                </button>
                                {item.hasOtp && (
                                  <button
                                    type="button"
                                    data-1p-fill={`${item.id}:otp`}
                                    disabled={busy !== null}
                                    onClick={() => { void handleFill(item.id, item.title, "otp"); }}
                                    className={BTN_BASE}
                                  >
                                    OTP
                                  </button>
                                )}
                              </div>
                            </li>
                          ))}
                        </ul>
                      </div>
                    )}
                  </div>
                )}
              </div>

              <button
                type="button"
                data-shared-browser-close-session=""
                disabled={busy !== null}
                onClick={() => { void handleCloseSession(); }}
                className={BTN_DANGER}
              >
                End session
              </button>
            </>
          )}

          {onClose && (
            <button type="button" onClick={onClose} className={BTN_BASE} data-shared-browser-dismiss="">
              Close
            </button>
          )}
        </div>
      </div>

      {/* Navigation bar */}
      <form onSubmit={e => { void handleOpenUrl(e); }} className="flex flex-wrap items-center gap-2" data-shared-browser-nav="">
        <select
          aria-label="Browser profile"
          value={profile}
          onChange={e => setProfile(e.target.value)}
          disabled={busy !== null}
          className="h-8 rounded-md !border !border-[var(--tr-input-line)] !bg-[var(--tr-surface-raised)] px-2 text-[12px] text-foreground"
        >
          {(state?.profiles ?? [{ id: "default", label: "Default" }, { id: "work", label: "Work" }, { id: "personal", label: "Personal" }]).map(p => (
            <option key={p.id} value={p.id}>
              {p.label}
            </option>
          ))}
        </select>

        {activeSession && (
          <div className="flex items-center gap-1">
            <button
              type="button"
              disabled={busy !== null || !activeSession.takeover}
              onClick={() => { void sendInput({ kind: "back" }, "back"); }}
              className={BTN_BASE}
              aria-label="Back"
            >
              ←
            </button>
            <button
              type="button"
              disabled={busy !== null || !activeSession.takeover}
              onClick={() => { void sendInput({ kind: "forward" }, "forward"); }}
              className={BTN_BASE}
              aria-label="Forward"
            >
              →
            </button>
            <button
              type="button"
              disabled={busy !== null || !activeSession.takeover}
              onClick={() => { void sendInput({ kind: "reload" }, "reload"); }}
              className={BTN_BASE}
              aria-label="Reload"
            >
              ↻
            </button>
          </div>
        )}

        <input
          type="text"
          aria-label="URL"
          data-shared-browser-url=""
          placeholder="https://example.com"
          value={urlInput}
          onChange={e => setUrlInput(e.target.value)}
          disabled={busy !== null}
          className={INPUT_CLS}
        />

        <button
          type="submit"
          data-shared-browser-go=""
          disabled={busy !== null || urlInput.trim() === ""}
          className={BTN_SIGNAL}
        >
          {activeSession ? "Go" : "Open"}
        </button>
      </form>

      {/* Status / Reason banners (Tint or danger only — never the warning colour) */}
      {activeSession?.takeoverReason && activeSession.takeover && (
        <div
          className="rounded-md !border !border-[var(--tr-tint-action)]/30 !bg-[var(--tr-tint-soft)] px-3 py-2 text-[12px] text-foreground"
          role="status"
        >
          Takeover active: {activeSession.takeoverReason}
        </div>
      )}
      {statusMessage && (
        <div className="rounded-md !border !border-[var(--tr-separator)] !bg-[var(--tr-surface-raised)] px-3 py-1.5 text-[12px] text-foreground" role="status">
          {statusMessage}
        </div>
      )}
      {error && (
        <div className="rounded-md !border !border-[var(--tr-danger)]/40 !bg-[var(--tr-danger-soft)] px-3 py-1.5 text-[12px] text-[var(--tr-danger)]" role="alert">
          {error}
        </div>
      )}

      {/* Live viewport */}
      <div
        ref={viewportRef}
        data-shared-browser-viewport=""
        onClick={handleViewportClick}
        onWheel={handleViewportWheel}
        className={cn(
          "relative flex min-h-[320px] flex-1 items-center justify-center overflow-hidden rounded-lg !border !border-line !bg-ground",
          activeSession?.takeover ? "cursor-crosshair" : "cursor-default",
        )}
      >
        {loading ? (
          <p className="text-[13px] text-muted-foreground">Loading shared browser…</p>
        ) : activeSession && frameSrc ? (
          <img
            src={frameSrc}
            alt={activeSession.title || activeSession.url}
            data-shared-browser-frame=""
            draggable={false}
            className="h-full w-full select-none object-contain"
          />
        ) : (
          <div className="flex max-w-sm flex-col items-center gap-2 px-6 text-center">
            <p className="text-[13.5px] font-medium text-foreground">No active browser session</p>
            <p className="text-[12px] text-muted-foreground">
              Enter a URL above to launch an isolated Chrome profile, or wait for an agent to open one.
            </p>
          </div>
        )}
      </div>

      {/* Direct typing controls when human has takeover */}
      {activeSession?.takeover && (
        <form onSubmit={e => { void handleSendText(e); }} className="flex flex-wrap items-center gap-2 border-t border-[var(--tr-separator)] pt-2">
          <input
            type={secureInput ? "password" : "text"}
            aria-label="Type into focused field"
            data-shared-browser-type-input=""
            placeholder={secureInput ? "Type securely (masked from agents)…" : "Type into focused browser field…"}
            value={typeInput}
            onChange={e => setTypeInput(e.target.value)}
            disabled={busy !== null}
            className={INPUT_CLS}
          />
          <label className="inline-flex items-center gap-1.5 text-[11.5px] text-muted-foreground">
            <input
              type="checkbox"
              checked={secureInput}
              onChange={e => setSecureInput(e.target.checked)}
            />
            Mask from agent
          </label>
          <button type="submit" disabled={busy !== null || typeInput === ""} className={BTN_BASE}>
            Send text
          </button>
          <button
            type="button"
            disabled={busy !== null}
            onClick={() => { void sendInput({ kind: "key", key: "Enter" }, "key"); }}
            className={BTN_BASE}
          >
            Enter
          </button>
          <button
            type="button"
            disabled={busy !== null}
            onClick={() => { void sendInput({ kind: "key", key: "Tab" }, "key"); }}
            className={BTN_BASE}
          >
            Tab
          </button>
        </form>
      )}
    </div>
  );
}

export function SharedBrowserDrawer({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}): React.ReactElement | null {
  if (!open) return null;
  return (
    <DialogPrimitive.Root open={open} onOpenChange={onOpenChange}>
      <DialogPrimitive.Portal
        container={typeof document === "undefined" ? undefined : document.querySelector<HTMLElement>("[data-view]") ?? undefined}
      >
        <DialogPrimitive.Overlay className="ui-dialog-overlay" />
        <DialogPrimitive.Content
          data-shared-browser-drawer=""
          aria-describedby={undefined}
          className="fixed inset-y-0 right-0 z-50 flex w-full max-w-4xl flex-col !border-l !border-[var(--tr-separator)] !bg-[var(--tr-surface-cell)] p-5 shadow-2xl focus:outline-none"
        >
          <DialogPrimitive.Title className="sr-only">Shared Browser</DialogPrimitive.Title>
          <SharedBrowserPanel onClose={() => onOpenChange(false)} />
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}
