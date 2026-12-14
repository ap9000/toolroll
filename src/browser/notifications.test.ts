// @vitest-environment happy-dom
import { beforeEach, describe, expect, test } from "vitest";
import { statusStateOf } from "../design/kit.js";
import {
  channelOffered,
  DEFAULT_NOTIFICATION_PREFERENCES,
  loadNotificationPreferences,
  setNotificationChannel,
  showListBadgeFor,
} from "./notifications.js";

beforeEach(() => {
  localStorage.clear();
});

describe("status state mapping", () => {
  test.each([
    [{ tone: "live" }, "working"],
    [{ word: "Building" }, "working"],
    [{ word: "Planning" }, "working"],
    [{ tone: "needs" }, "needs"],
    [{ tone: "ask" }, "needs"],
    [{ word: "Blocked" }, "needs"],
    [{ tone: "failed" }, "error"],
    [{ word: "Failed" }, "error"],
    [{ word: "Offline" }, "error"],
    [{ tone: "done" }, "done"],
    [{ verified: true, tone: "" }, "done"],
    [{ verified: true, tone: "ask", word: "Review needed" }, "done"],
    [{ verified: true, tone: "failed" }, "error"],
    [{ verified: true, tone: "ask", word: "Needs you" }, "needs"],
    [{ word: "Complete" }, "done"],
    [{ tone: "" }, "idle"],
    [{ word: "Queued" }, "idle"],
    [{ word: "Waiting" }, "idle"],
    [{ word: "Stopped" }, "idle"],
  ] as const)("maps %j to %s", (input, expected) => {
    expect(statusStateOf(input)).toBe(expected);
  });
});

describe("notification preferences", () => {
  test("defaults match the four-state channel policy", () => {
    const prefs = loadNotificationPreferences();
    expect(prefs).toEqual(DEFAULT_NOTIFICATION_PREFERENCES);
    expect(prefs.needs).toEqual({ listBadge: true, systemNotification: true, appBadge: true, sound: true });
    expect(prefs.error).toEqual({ listBadge: true, systemNotification: true, appBadge: true, sound: true });
    expect(prefs.done).toEqual({ listBadge: false, systemNotification: true, appBadge: false, sound: false });
    expect(prefs.working).toEqual({ listBadge: true, systemNotification: false, appBadge: false, sound: false });
    expect(showListBadgeFor("needs", prefs)).toBe(true);
    expect(showListBadgeFor("error", prefs)).toBe(true);
    expect(showListBadgeFor("done", prefs)).toBe(false);
    expect(showListBadgeFor("working", prefs)).toBe(true);
    expect(showListBadgeFor("idle", prefs)).toBe(false);
  });

  test("toggling a channel persists cleanly", () => {
    setNotificationChannel("done", "listBadge", true);
    setNotificationChannel("needs", "sound", false);
    const loaded = loadNotificationPreferences();
    expect(loaded.done.listBadge).toBe(true);
    expect(loaded.needs.sound).toBe(false);
    expect(loaded.error.sound).toBe(true);
  });
});

test("the web offers alerts and sound only for Needs you, the one state the chime can tell", () => {
  for (const state of ["working", "error", "done"] as const) {
    expect(channelOffered(state, "systemNotification")).toBe(false);
    expect(channelOffered(state, "sound")).toBe(false);
    expect(channelOffered(state, "listBadge")).toBe(true);
  }
  expect(channelOffered("needs", "systemNotification")).toBe(true);
  expect(channelOffered("needs", "sound")).toBe(true);
});
