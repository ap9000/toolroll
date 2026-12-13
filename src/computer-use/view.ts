import { randomUUID } from "node:crypto";
import type { Store } from "../store.js";
import { grant, lease } from "./authority.js";
import { closePicker, consentSheet, waitingDecision } from "./consent.js";
import { audit, causes, type Cause } from "./ledger.js";
import { interruptMac, leases, pending, transition } from "./lifecycle.js";
import { connections } from "./native.js";
import { digest, observed, refusal, result, screen } from "./observation.js";
import { computerCall, currentLaunch } from "./service.js";
import { operation, type App, type Binding, type Command, type Reply, type Signal } from "./wire.js";

type Finish = (value: unknown) => void;
const pause = (reason: string) => refusal("paused:" + reason);
const cancelled = () => result({ granted: false });
const openCard = (store: Store, run: unknown) => typeof run === "number" &&
  !!store.handle.prepare("SELECT 1 FROM decision WHERE run=? AND state IN ('open','expired')").get(run);

function binding(store: Store, launchId: string) {
  const row = store.handle.prepare(`SELECT * FROM computer_use_grant WHERE launch_id=? AND kind='view'
    AND state IN ('active','paused')`).get(launchId);
  if (!row) return null;
  const target: Binding = {
    launchId, grantId: String(row["grant_id"]), windowId: Number(row["window_id"]),
    uid: Number(row["uid"]), sessionId: String(row["session_id"]),
    codeRequirement: String(row["code_requirement"]), bundleId: row["bundle_id"] as Binding["bundleId"],
  };
  return { target, expiresAt: Number(row["expires_at"]), paused: row["state"] === "paused", reason: String(row["reason"]) };
}

function interrupt(store: Store, cause: Cause, now: Date) {
  const id = pending.get(store)?.launchId ?? leases.get(store)?.launchId;
  if (cause === "stop_all" || cause === "session_mismatch" || cause === "logout" || cause === "user_switch" ||
      cause === "permissions_changed" || cause === "heartbeat_lost") interruptMac(store, cause, now);
  else if (id) transition(store, id, cause, now);
  if (id && cause === "takeover") audit(store, { v: "cu.v1", launchId: id, event: "takeover", outcome: "paused" }, now);
}

// One outstanding exchange per Mac. Retire its reply id before resolving a
// refusal. A late response cannot satisfy a later call, even on the same grant.
function exchange(store: Store, app: App, command: Command, launchId: string, finish: Finish,
  receive: (reply: Reply, now: Date) => void, dropped?: (cause: Cause) => void) {
  let cancel = () => {};
  const clear = () => {
    pending.delete(store);
    cancel();
    clearTimeout(timer);
  };
  const job = {
    launchId,
    ...(command.type === "pick" || command.type === "consent" ? { cancelPicker: () => {
      clear();
      app.tell({ type: "cancel", launchId });
      finish(cancelled());
    } } : {}),
    interrupt(cause: Cause) {
      clear();
      dropped?.(cause);
      finish(causes[cause] === "paused" ? pause(cause) : refusal(cause));
    },
  };
  const timer = setTimeout(() => {
    if (pending.get(store) !== job) return;
    store.transact(() => {
      clear();
      closePicker(store, launchId, new Date());
      if (command.type === "pick" || command.type === "consent") {
        app.tell({ type: "cancel", launchId });
        finish(cancelled());
      } else {
        transition(store, launchId, "heartbeat_lost", new Date());
        dropped?.("heartbeat_lost");
        finish(pause("heartbeat_lost"));
      }
    });
  }, dropped ? 10_000 : 45_000);
  pending.set(store, job);
  cancel = app.ask(command, reply => {
    if (pending.get(store) !== job) return;
    store.transact(() => {
      const now = new Date();
      if (reply.type === "interrupted") {
        interrupt(store, reply.cause, now);
        return;
      }
      const live = currentLaunch(store, launchId, now);
      if (pending.get(store) !== job) return;
      if (!live.ok || connections.get(store)?.app !== app || live.evidence.person !== app.person) {
        job.interrupt("launch_inactive");
        return;
      }
      clear();
      receive(reply, now);
    });
  });
}

function requestView(store: Store, app: App, launchId: string, args: { app: string; purpose: string }, finish: Finish,
  now: Date, check: Extract<ReturnType<typeof currentLaunch>, { ok: true }>) {
  const { person, term, task, peer } = check.evidence;
  const run = check.row["run_id"], provider = String(check.row["provider"]);
  const { app: bundleId, purpose } = args;
  if (!term.apps.some(id => id === bundleId)) return finish(refusal("outside_term"));
  if (binding(store, launchId)) return finish(refusal("already_granted"));
  if (leases.has(store) || pending.has(store)) return finish(refusal("busy"));
  if (openCard(store, run)) return finish(pause("decision_open"));
  const decision = typeof run === "number" ? waitingDecision(store, run, person, launchId, now) : null;
  const waiting = () => decision === null || store.getDecision(decision)?.state === "open";
  const end = (value: unknown) => {
    const at = new Date();
    closePicker(store, launchId, at);
    if (!binding(store, launchId)) audit(store, { v: "cu.v1", launchId, event: "request", op: "request_view", outcome: "refused" }, at);
    finish(value);
  };
  const decisionId = randomUUID();
  audit(store, { v: "cu.v1", launchId, event: "request", op: "request_view", outcome: "active" }, now);
  exchange(store, app, { type: "pick", bundleId, purpose, person, launchId }, launchId, end, (selection, at) => {
    if (!waiting() || selection.type !== "selected") return end(cancelled());
    const { window } = selection;
    if (window.sessionId !== peer.sessionId || window.uid !== peer.uid) {
      interruptMac(store, "session_mismatch", at);
      return end(refusal("session_mismatch"));
    }
    if (window.bundleId !== bundleId) {
      transition(store, launchId, "app_mismatch", at);
      return end(refusal("app_mismatch"));
    }
    const sheet = consentSheet(launchId, decisionId, window, provider, task);
    exchange(store, app, sheet, launchId, end, (answer, when) => {
      if (!waiting() || answer.type !== "allow" || answer.decisionId !== decisionId) return end(cancelled());
      const target = window;
      const approved = grant(store, { ...target, launchId, kind: "view", decisionId, duration: answer.duration,
        windowTitleHash: digest(answer.title), answeredBy: app.person, answeredVia: "mac" }, when);
      if (!approved.ok) return end(refusal(approved.reason));
      const bound = { ...target, launchId, grantId: approved.grantId };
      const held = lease(store, { ...bound, kind: "view" }, when);
      if (!held.ok) {
        transition(store, launchId, "ineligible", when);
        return end(refusal(held.reason));
      }
      app.tell({ type: "active", target: bound, expiresAt: approved.expiresAt });
      end(screen({ granted: true, window: answer.title, windowId: window.windowId }));
    });
  });
}

export function viewCall(store: Store, header: string | undefined, secret: string | null, input: unknown): Promise<{ status: number; body: unknown }> {
  return new Promise(send => store.transact(() => {
    const now = new Date(), auth = computerCall(store, header, now, secret);
    if (!("launchId" in auth)) return send({ status: auth.status, body: auth.status === 409 ? pause(auth.error) : refusal(auth.error) });
    const resolve = (body: unknown) => send({ status: 200, body });
    const { launchId } = auth;
    const op = operation.safeParse(input).data;
    const deny = (reason: string) => {
      audit(store, { v: "cu.v1", launchId, event: "request", outcome: "refused", ...(op && { op: op.name }) }, now);
      resolve(refusal(reason));
    };
    if (!op) return deny("unsupported_operation");
    const app = connections.get(store)?.app;
    const live = auth.checked;
    if (!app || app.person !== live.evidence.person) return deny("not_connected");
    const grant = binding(store, launchId);
    if (grant && grant.expiresAt <= now.getTime()) {
      transition(store, launchId, "expired", now, grant.target.grantId);
      return deny("expired");
    }
    if (grant?.paused) return deny("paused:" + grant.reason);
    if (op.name === "request_view") return requestView(store, app, launchId, op.arguments, resolve, now, live);
    if (!grant) return deny("consent_required");
    const { target, expiresAt } = grant;
    const held = leases.get(store);
    if (held?.grantId !== target.grantId || held.state !== "active" || held.launchId !== launchId ||
        held.uid !== target.uid || held.sessionId !== target.sessionId) {
      transition(store, launchId, "lease_lost", now);
      return deny("paused:lease_lost");
    }
    if (op.name !== "request_human_takeover" && pending.has(store)) return deny("busy");
    const checked = lease(store, { ...target, windowId: op.arguments.windowId ?? target.windowId, kind: "view" }, now);
    if (!checked.ok) return deny(checked.reason);
    if (openCard(store, live.row["run_id"])) {
      transition(store, launchId, "decision_open", now);
      return deny("paused:decision_open");
    }
    if (op.name === "request_human_takeover") {
      interrupt(store, "takeover", now);
      app.tell({ type: "pause", launchId, reason: "takeover", message: op.arguments.reason });
      return resolve(result({ paused: true }));
    }
    const event = { v: "cu.v1", event: "operation", launchId, grantId: target.grantId, bundleId: target.bundleId, op: op.name } as const;
    const drop = (cause: Cause) => audit(store, { ...event, cause,
      outcome: causes[cause] === "paused" ? "dropped_at_pause" : "dropped_after_stop" }, new Date());
    const generation = leases.get(store);
    exchange(store, app, { type: op.name, target, expiresAt }, launchId, resolve, (answer, at) => {
      if (openCard(store, live.row["run_id"])) {
        transition(store, launchId, "decision_open", at);
        drop("decision_open");
        return resolve(pause("decision_open"));
      }
      if (generation !== leases.get(store) || answer.type !== op.name || answer.target.grantId !== target.grantId ||
          answer.target.launchId !== launchId) {
        transition(store, launchId, "lease_lost", at);
        drop("lease_lost");
        return resolve(pause("lease_lost"));
      }
      const restored = lease(store, { ...answer.target, kind: "view" }, at);
      if (!restored.ok) {
        const reason = binding(store, launchId)?.reason;
        drop(restored.reason === "paused" ? "lease_lost" : "launch_inactive");
        return resolve(reason ? pause(reason) : refusal(restored.reason));
      }
      const data = observed(answer);
      audit(store, { ...event, ...data?.detail, outcome: data ? "ok" : "refused" }, at);
      resolve(data?.response ?? refusal("invalid_observation"));
    }, drop);
  }));
}

// Only authenticated Mac events reach this entry. Resume is a fresh local
// preview decision. The preview itself never crosses the socket.
export function macSignal(store: Store, signal: Signal) {
  store.transact(() => {
    const connection = connections.get(store), peer = connection?.current(), app = connection?.app;
    if (!peer || !app) return;
    const now = new Date();
    if (peer.uid !== signal.uid || peer.sessionId !== signal.sessionId) {
      interruptMac(store, "session_mismatch", now);
      connection?.close();
      return;
    }
    if (signal.type === "ready") {
      // Reconnect restores only the paused indicator and the person's controls.
      // A new lease still requires a preview and a positive handback.
      const row = store.handle.prepare(`SELECT g.launch_id FROM computer_use_grant g JOIN computer_use_launch l USING(launch_id)
        WHERE g.kind='view' AND g.state='paused' AND l.state='active' AND g.expires_at>? AND l.person=? AND l.peer_id=?`)
        .get(now.getTime(), app.person, peer.peerId);
      if (!row) return;
      const launchId = String(row["launch_id"]), grant = binding(store, launchId);
      if (!grant?.paused || !currentLaunch(store, launchId, now).ok) return;
      const { target, expiresAt, reason } = grant;
      if (!Object.hasOwn(causes, reason) || causes[reason as Cause] !== "paused") return;
      leases.set(store, { launchId, grantId: target.grantId, uid: peer.uid, sessionId: peer.sessionId,
        state: "paused", pausedReason: reason as Cause });
      app.tell({ type: "restore", target, expiresAt, reason });
      return;
    }
    if (signal.type === "interrupt") {
      const id = pending.get(store)?.launchId ?? leases.get(store)?.launchId;
      interrupt(store, signal.cause, now);
      if (signal.cause === "stopped" && id) app.tell({ type: "release", launchId: id });
      if (signal.cause === "user_switch" || signal.cause === "logout" || signal.cause === "session_mismatch") connection?.close();
      return;
    }
    if (signal.type !== "resume" || pending.has(store)) return;
    const row = store.handle.prepare("SELECT launch_id FROM computer_use_grant WHERE grant_id=? AND state='paused'").get(signal.grantId);
    if (!row) return;
    const launchId = String(row["launch_id"]), grant = binding(store, launchId);
    const live = currentLaunch(store, launchId, now);
    if (!grant?.paused || !live.ok || live.evidence.person !== app.person || grant.target.grantId !== signal.grantId ||
        openCard(store, live.row["run_id"]) || grant.expiresAt <= now.getTime()) return;
    const { target, expiresAt } = grant;
    exchange(store, app, { type: "preview", target, expiresAt }, launchId, () => {}, (answer, at) => {
      if (answer.type !== "continued" || answer.target.launchId !== launchId || answer.target.grantId !== signal.grantId) {
        transition(store, launchId, "stopped", at);
        app.tell({ type: "release", launchId });
        return;
      }
      if (openCard(store, live.row["run_id"]) || !binding(store, launchId)?.paused) return;
      const resumed = lease(store, { ...answer.target, kind: "view" }, at, app.person);
      if (!resumed.ok) return;
      audit(store, { v: "cu.v1", launchId, grantId: signal.grantId, event: "handback", outcome: "active" }, at);
      app.tell({ type: "active", target, expiresAt });
    });
  });
}
