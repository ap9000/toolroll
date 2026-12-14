/**
 * Per-state notification channel settings for the web console, matching Mac and iPhone:
 * Needs you and Error get all four channels, Done gets a notification, Working gets the list badge only.
 */
import { useSyncExternalStore } from "react";
import type { StatusState } from "../design/kit.js";

export type ActiveStatusState = Exclude<StatusState, "idle">;

export type NotificationChannels = {
  listBadge: boolean;
  systemNotification: boolean;
  appBadge: boolean;
  sound: boolean;
};

export type NotificationStatePreferences = Record<ActiveStatusState, NotificationChannels>;

export const NOTIFICATION_STATES: readonly { key: ActiveStatusState; label: string }[] = [
  { key: "needs", label: "Needs you" },
  { key: "error", label: "Error" },
  { key: "done", label: "Done" },
  { key: "working", label: "Working" },
];

export const NOTIFICATION_CHANNELS: readonly { key: keyof NotificationChannels; label: string }[] = [
  { key: "listBadge", label: "List badge" },
  { key: "systemNotification", label: "Notification" },
  { key: "appBadge", label: "App badge" },
  { key: "sound", label: "Sound" },
];

/** Whether the web console can deliver this channel for this state. Only Needs you alerts and sounds here: the chime
 * tells new asks (chime.ts); Done, Error and Working would need per-event ids from the server, since counts fall as
 * well as rise and can't tell a new event from an old one. */
export function channelOffered(state: ActiveStatusState, channel: keyof NotificationChannels): boolean {
  return state === "needs" || channel === "listBadge" || channel === "appBadge";
}

export const DEFAULT_NOTIFICATION_PREFERENCES: NotificationStatePreferences = {
  needs: { listBadge: true, systemNotification: true, appBadge: true, sound: true },
  error: { listBadge: true, systemNotification: true, appBadge: true, sound: true },
  done: { listBadge: false, systemNotification: true, appBadge: false, sound: false },
  working: { listBadge: true, systemNotification: false, appBadge: false, sound: false },
};

const STORAGE_KEY = "toolroll.notifications.states.v1";
const listeners = new Set<() => void>();
let cachedRaw: string | null | undefined;
let cachedValue: NotificationStatePreferences = DEFAULT_NOTIFICATION_PREFERENCES;

function readStorage(): string | null {
  try { return typeof window === "undefined" ? null : window.localStorage.getItem(STORAGE_KEY); } catch { return null; }
}

function parseChannels(raw: unknown, fallback: NotificationChannels): NotificationChannels {
  if (!raw || typeof raw !== "object") return { ...fallback };
  const obj = raw as Partial<Record<keyof NotificationChannels, unknown>>;
  return {
    listBadge: typeof obj.listBadge === "boolean" ? obj.listBadge : fallback.listBadge,
    systemNotification: typeof obj.systemNotification === "boolean" ? obj.systemNotification : fallback.systemNotification,
    appBadge: typeof obj.appBadge === "boolean" ? obj.appBadge : fallback.appBadge,
    sound: typeof obj.sound === "boolean" ? obj.sound : fallback.sound,
  };
}

export function hasSavedNotificationPreferences(): boolean {
  return readStorage() !== null;
}

export function loadNotificationPreferences(): NotificationStatePreferences {
  const raw = readStorage();
  if (raw === cachedRaw) return cachedValue;
  cachedRaw = raw;
  if (raw === null) {
    cachedValue = DEFAULT_NOTIFICATION_PREFERENCES;
    return cachedValue;
  }
  try {
    const parsed = JSON.parse(raw) as Partial<Record<ActiveStatusState, unknown>> | null;
    cachedValue = {
      needs: parseChannels(parsed?.needs, DEFAULT_NOTIFICATION_PREFERENCES.needs),
      error: parseChannels(parsed?.error, DEFAULT_NOTIFICATION_PREFERENCES.error),
      done: parseChannels(parsed?.done, DEFAULT_NOTIFICATION_PREFERENCES.done),
      working: parseChannels(parsed?.working, DEFAULT_NOTIFICATION_PREFERENCES.working),
    };
  } catch {
    cachedValue = DEFAULT_NOTIFICATION_PREFERENCES;
  }
  return cachedValue;
}

export function setNotificationChannel(state: ActiveStatusState, channel: keyof NotificationChannels, value: boolean): NotificationStatePreferences {
  const current = loadNotificationPreferences();
  const next: NotificationStatePreferences = {
    ...current,
    [state]: { ...current[state], [channel]: value },
  };
  const serialized = JSON.stringify(next);
  cachedRaw = serialized;
  cachedValue = next;
  try { window.localStorage.setItem(STORAGE_KEY, serialized); } catch { /* private or read-only storage */ }
  for (const listener of listeners) listener();
  return next;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  const onStorage = (event: StorageEvent) => {
    if (event.key === STORAGE_KEY || event.key === null) {
      cachedRaw = undefined;
      listener();
    }
  };
  if (typeof window !== "undefined") window.addEventListener("storage", onStorage);
  return () => {
    listeners.delete(listener);
    if (typeof window !== "undefined") window.removeEventListener("storage", onStorage);
  };
}

export function useNotificationPreferences(): NotificationStatePreferences {
  return useSyncExternalStore(subscribe, loadNotificationPreferences, () => DEFAULT_NOTIFICATION_PREFERENCES);
}

export function showListBadgeFor(state: StatusState, prefs: NotificationStatePreferences = loadNotificationPreferences()): boolean {
  return state !== "idle" && prefs[state].listBadge;
}

export function updateWebAppBadge(counts: Partial<Record<ActiveStatusState, number>>, prefs: NotificationStatePreferences = loadNotificationPreferences()): void {
  if (typeof navigator === "undefined") return;
  const nav = navigator as Navigator & { setAppBadge?: (count?: number) => Promise<void>; clearAppBadge?: () => Promise<void> };
  if (typeof nav.setAppBadge !== "function") return;
  let total = 0;
  for (const { key } of NOTIFICATION_STATES) {
    if (prefs[key].appBadge) total += counts[key] ?? 0;
  }
  if (total > 0) void nav.setAppBadge(total).catch(() => {});
  else void nav.clearAppBadge?.().catch(() => {});
}
