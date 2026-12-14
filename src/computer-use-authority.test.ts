import { expect, test } from "vitest";
import { active } from "../test/computer-use.js";
import { grant, lease } from "./computer-use/authority.js";
import { causes, type Cause } from "./computer-use/ledger.js";
import { interruptMac } from "./computer-use/lifecycle.js";

test("grant and lease narrow the term, login, operation, window and expiry", () => {
  const { store, db, now, answer, target } = active();
  expect(grant(store, { ...answer, kind: "control" }, now)).toMatchObject({ reason: "outside_term" });
  expect(grant(store, { ...answer, bundleId: "com.apple.iphonesimulator" }, now)).toMatchObject({ reason: "outside_term" });
  expect(grant(store, { ...answer, sessionId: "another" }, now)).toMatchObject({ reason: "session_mismatch" });
  db.prepare("UPDATE computer_use_launch SET expires_at=?").run(now.getTime() + 1000);
  const g = grant(store, { ...answer, duration: "15m" }, now);
  if (!g.ok) throw Error(g.reason);
  expect(g.expiresAt).toBe(now.getTime() + 1000);
  const request = { ...target, grantId: g.grantId };
  expect(lease(store, { ...request, kind: "control" }, now)).toMatchObject({ ok: false });
  expect(lease(store, request, now)).toEqual({ ok: true });
  interruptMac(store, "human_input", now);
  expect(lease(store, request, now)).toMatchObject({ reason: "paused" });
  expect(lease(store, request, now, "alex")).toEqual({ ok: true });
  expect(lease(store, { ...request, windowId: 8 }, now)).toMatchObject({ reason: "window_mismatch" });
  expect(lease(store, request, now, "alex")).toMatchObject({ reason: "consent_required" });
  expect(db.prepare("SELECT state FROM computer_use_grant").get()).toEqual({ state: "revoked" });
});

test("each cause has a single outcome and terminal states never resume", () => {
  const expected = {
    paused: ["human_input","focus_changed","secure_field","excluded_app","decision_open","heartbeat_lost","lease_lost","locked","sleep","takeover"],
    revoked: ["stopped","stop_all","task_stopped","turn_stopped","access_revoked","project_disabled","app_removed","permissions_changed","app_mismatch","window_gone","owner_changed","window_mismatch","term_mismatch","launch_inactive","ineligible","user_switch","logout","session_mismatch"],
    expired: ["expired"], completed: ["launch_ended"],
  } as const;
  expect(Object.values(expected).flat().sort()).toEqual(Object.keys(causes).sort());
  const { store, db, now, answer } = active();
  expect(grant(store, answer, now).ok).toBe(true);
  store.transact(() => {
    for (const [state, list] of Object.entries(expected)) for (const cause of list) {
      db.exec("SAVEPOINT before_event");
      interruptMac(store, cause as Cause, now);
      expect(db.prepare("SELECT state,reason FROM computer_use_grant").get()).toEqual({ state, reason: cause });
      expect(db.prepare("SELECT state FROM computer_use_launch").get()).toEqual({ state: state === "paused" ? "active" : state });
      db.exec("ROLLBACK TO before_event; RELEASE before_event");
    }
  });
});

test("the lease checks the persisted grant against the original term again", () => {
  const { store, db, now, answer, target } = active();
  const g = grant(store, answer, now);
  if (!g.ok) throw Error(g.reason);
  db.exec("UPDATE computer_use_grant SET bundle_id='com.apple.iphonesimulator'");
  expect(lease(store, { ...target, bundleId: "com.apple.iphonesimulator", grantId: g.grantId }, now)).toMatchObject({ reason: "term_mismatch" });
  expect(db.prepare("SELECT state FROM computer_use_grant").get()).toEqual({ state: "revoked" });
});
