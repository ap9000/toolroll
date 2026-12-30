/**
 * Easy-start C1, the adapter inventory: every way into this console is classified for a laptop's local owner, and a
 * new one fails here until someone decides it. Route rows (each marked allow or deny, an allow naming its act), the
 * edge rows (each in EDGE_LOCAL), the one WebSocket listener, every lead proposal kind and chat operation, every
 * declared CLI command — and every GET, requested with a signed-in cookie against a seeded store, writes nothing but the
 * allowlisted bookkeeping (the session's last-seen touch and a review's ceremony nonce).
 */
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { EDGE_LOCAL, LOCAL_MARKED_IDS, ROUTES } from "./route-table.js";
import { CHAT_ACTION_LOCAL_ACTS, CHAT_TASK_ACTION_LOCAL_ACTS, LOCAL_OWNER_ACTS, LOCAL_OWNER_PROPOSALS, PROPOSAL_LOCAL_ACTS, localOwnerMayConfirm } from "../local-owner.js";
import { CHAT_ACTIONS } from "../chat-actions.js";
import { CHAT_TASK_ACTIONS } from "../chat-task-actions.js";
import { GUIDE_INVOCATIONS, LOCAL_ALLOWED_INVOCATIONS, LOCAL_POLICY } from "../surface.js";
import { inReadOnlyRequest } from "../read-only-request.js";
import { openQuietWorld, type QuietWorld } from "../../test/quiet-world.js";

test("every route row is marked for the local owner; an allow names one of its acts; no mark names a missing row", () => {
  for (const row of ROUTES) {
    expect(["allow", "deny"], row.id).toContain(row.local);
    if (row.local === "allow") expect(LOCAL_OWNER_ACTS, row.id).toContain(row.localAct);
    else expect(row.localAct, row.id).toBeNull();
  }
  const ids = new Set(ROUTES.map(row => row.id));
  expect(LOCAL_MARKED_IDS.filter(id => !ids.has(id))).toEqual([]);
  // The console write routes a local owner may make, pinned: adding one is a decision this test makes someone write down.
  const isWrite = (method: string): boolean => method === "POST" || method === "PATCH" || method === "PUT" || method === "DELETE";
  expect(ROUTES.filter(row => row.stage === "console" && isWrite(row.method) && row.local === "allow").map(row => `${row.id}=${row.localAct}`).sort()).toEqual([
    // A Flexible thread's owner answers its agent's request, as a task's question is answered (F3; refused while Flexible is off).
    "agents.live.thread.answer=answer-question",
    // Ending one's own thread (final; it only narrows: engine-api.ts threadClose checks the act).
    "agents.live.thread.end=end-thread",
    // Saving one's own thread's work as a branch (everyday 9 B1: engine-api.ts threadSave checks the act; it grants nothing).
    "agents.live.thread.save=save-thread",
    // Ship on a password-free laptop (the owner's D1: engine-api.ts threadShip checks this exact act and the laptop
    // predicate); cancelling a Ship only narrows; sending one back is a reply.
    "agents.live.thread.ship-cancel=cancel-ship", "agents.live.thread.ship-send-back=reply-thread", "agents.live.thread.ship=ship-thread",
    // Starting a thread: the laptop owner's yes to its terms card (engine-api.ts threadStart checks this exact act).
    "agents.live.thread.start=start-thread",
    // Stopping one's own thread's agent (it only narrows: engine-api.ts threadClose checks the act).
    "agents.live.thread.stop=stop-thread",
    // Reply: the owner's next message to their own thread (engine-api.ts threadTurn checks this exact act).
    "agents.live.thread.turn=reply-thread",
    "agents.seen=mark-seen", "agents.watch=watch-agent",
    // Shared Browser (`browser.v1`): open, human takeover/input, host-side 1Password fill, and close.
    "api.browser.close=shared-browser", "api.browser.open=shared-browser", "api.browser.takeover=shared-browser",
    // Agent-to-agent handoffs (Direct Chat + Task): transfer worktree/clone to another agent.
    "api.direct-chats.fork=direct-chat-manage",
    "api.direct-chats.handoff=direct-chat-manage",
    "api.direct-chats.rewind=direct-chat-manage",
    // Standing Directions: global and project rules managed via HTTP / Engine API.
    "api.directions.add=manage-directions", "api.directions.remove=manage-directions", "api.directions.update=manage-directions",
    "api.tasks.handoff=change-task-agents",
    "chat.attachments=lead-send", "chat.file=file-task", "chat.mate-end=lead-send", "chat.mate-follow=lead-send", "chat.mate-mint=lead-send", "chat.mate-new=lead-send",
    "chat.mate-stop=lead-send", "chat.mate-take-back=lead-send", "chat.proposal.confirm=lead-send", "chat.proposal.dismiss=lead-send", "chat.queued-remove=lead-send", "chat.send=lead-send",
    "decision.answer=answer-question",
    // Direct Chat (server-backed local-clone agent chats, loopback + solo only; src/server/direct-chat.ts re-checks each act).
    "direct-chat.apply-main=direct-chat-manage", "direct-chat.attach=direct-chat-send", "direct-chat.delete=direct-chat-manage",
    "direct-chat.model=direct-chat-manage", "direct-chat.page-reply=direct-chat-send", "direct-chat.page-ship-review=read", "direct-chat.page-ship=direct-chat-ship", "direct-chat.queue=direct-chat-send", "direct-chat.repair=direct-chat-manage", "direct-chat.secret-choices=direct-chat-send", "direct-chat.send=direct-chat-send", "direct-chat.ship-cancel=direct-chat-manage",
    "direct-chat.ship-preview=read", "direct-chat.ship=direct-chat-ship", "direct-chat.start=direct-chat-start", "direct-chat.step=direct-chat-send", "direct-chat.stop=direct-chat-stop", "direct-chat.turbo=direct-chat-send",
    // The Agents screen (terminal workbench): looking for agents again, an agent's own sign-in or install in a pane, and
    // the installation's models on a solo install (model-choices.ts re-checks `change-models` and solo).
    "engine.agents-attest=check-agent",
    "engine.agents-check=check-agents",
    "engine.browser.close=shared-browser", "engine.browser.open=shared-browser", "engine.browser.takeover=shared-browser",
    "engine.canvas.capture=canvas-capture",
    // The Needs-you tray: answering or dismissing the lead's question and saving an answer are the owner's own messages (chat.ts re-checks the asked person).
    "engine.chat.ask-answer=lead-send", "engine.chat.ask-dismiss=lead-send",
    "engine.chat.crew=lead-send", "engine.chat.queued-remove=lead-send", "engine.chat.reorder=lead-send", "engine.chat.send=lead-send", "engine.chat.take-back=lead-send",
    // Where the owner has read to in a thread (chat-thread.ts re-checks the thread's admission).
    "engine.chat.thread-read=mark-seen", "engine.chat.tray-draft-remove=lead-send", "engine.chat.tray-draft=lead-send",
    "engine.direct-chats.fork=direct-chat-manage",
    "engine.direct-chats.handoff=direct-chat-manage",
    "engine.direct-chats.rewind=direct-chat-manage",
    "engine.directions.add=manage-directions", "engine.directions.remove=manage-directions", "engine.directions.update=manage-directions",
    "engine.lead.provider=choose-default-agent",
    // Roadmap: managing items/views/import/split/config uses `roadmap-manage`; filter-preview & promote-preview are `read`; promote uses `file-task`.
    "engine.roadmap.bulk=roadmap-manage", "engine.roadmap.comments=roadmap-manage", "engine.roadmap.config=roadmap-manage",
    "engine.roadmap.create=roadmap-manage", "engine.roadmap.deps=roadmap-manage", "engine.roadmap.filter-preview=read",
    "engine.roadmap.import=roadmap-manage", "engine.roadmap.labels=roadmap-manage",
    "engine.roadmap.link=roadmap-manage", "engine.roadmap.move=roadmap-manage", "engine.roadmap.promote-preview=read",
    "engine.roadmap.promote=file-task", "engine.roadmap.split=roadmap-manage", "engine.roadmap.update=roadmap-manage",
    "engine.roadmap.views-delete=roadmap-manage", "engine.roadmap.views=roadmap-manage",
    "engine.tasks.handoff=change-task-agents",
    // The Mac app's Automations screen: pause, resume and run now (check or press) of an existing trigger, each its own act
    // (flows.ts triggerAct re-checks it); share, renew, secret, setup, sender, scope, remove, unshare and dropped stay denied.
    "flow.trigger.check=trigger-run", "flow.trigger.pause=trigger-pause", "flow.trigger.press=trigger-run", "flow.trigger.resume=trigger-resume",
    // Dismissing an agent-reported harness problem (rm-157 B3): narrows/clears an alert row; dismissHarnessProblem re-checks scope.
    "harness-problems.dismiss=mark-seen",
    "mode.confirm=mode-sign", "mode.revoke=mode-sign", "mode.sign=mode-sign",
    "projects.github-list=add-project", "projects.onboard-confirm=add-project", "projects.onboard-preview=add-project",
    "projects.open=add-project", "projects.select=read", "release.start=start-release", "run.act.checks=run-checks", "run.act.comment=request-revision", "run.act.note=request-revision", "run.act.revise=request-revision", "settings.advanced=view-preference", "settings.appearance-send=view-preference", "settings.code-map=code-map-switch",
    // Threads' setup from the workbench's `w` link (threads-everyday S6): saving, checking and turning terms on take a
    // password typed into the form (local-owner.ts LOCAL_PASSWORD_ACTS); removing your own sign-in only narrows.
    "settings.flexible-sign-in-check=flexible-sign-in-check", "settings.flexible-sign-in-clear=flexible-sign-in-clear", "settings.flexible-sign-in=flexible-sign-in-save",
    // Settings → General: interactive agent threads on (a password typed into the form) or off (the handler re-checks
    // `flexible-switch` in its write).
    "settings.flexible=flexible-switch",
    "settings.knowledge-note=memory-review", "settings.knowledge-tidy=memory-review", "settings.lead-on=choose-default-agent", "settings.learning-change=reduce-learning",
    // Results routing: lowering only, each in its exact act (route-store.ts proveRuleDoor re-checks it in the write).
    "settings.models-agent=change-models", "settings.models-apply=change-models", "settings.models-not-now=dismiss-suggestion", "settings.models-stop=trial-stop", "settings.models-suggest-off=dismiss-suggestion", "settings.models-turn-off=routing-turn-off",
    "settings.project-check-access=project-check-access",
    // A project's Flexible terms: turning on takes a password typed into the form; lowering and off only narrow.
    "settings.project-flexible=project-flexible",
    // A project's "The lead approves build plans": off is one click; on checks fastOwnerMay("lead-config") or password.
    "settings.project-lead-plans=project-lead-plans",
    "settings.project-live-view=project-live-view",
    "settings.project-network=project-network",
    "settings.project-sandbox=project-sandbox",
    "settings.project-turbo=project-turbo",
    // Global skill library (v186): solo owner manages library skills, GitHub bundles, opt-outs and local sync without a password.
    "settings.skills-library=skill-library",
    // Settings → General: task sizing on or off (the handler re-checks `task-sizing-switch` in its write).
    "settings.task-sizing=task-sizing-switch",
    "task.act.approve=approve-plan", "task.act.archive=archive-task", "task.act.cancel=stop-run", "task.act.complete=complete-task", "task.act.follow-through=request-revision", "task.act.hold=pause-run", "task.act.keep-grown=approve-plan", "task.act.land=land-task", "task.act.merge=pr-merge", "task.act.move-to-roadmap=roadmap-manage",
    "task.act.pause=pause-run", "task.act.plan=request-plan", "task.act.reply=answer-question", "task.act.requeue=retry-build", "task.act.restore=archive-task", "task.act.resume-arm=resume-run", "task.act.resume=resume-run",
    // The Mac app's Change Models for one task (local-owner-acts.ts localOwnerChangeAgents re-checks this exact act; an
    // approved task stays approved only when nothing but the picked agent changed).
    "task.act.route=change-task-agents",
    "task.act.steer=lead-send", "task.act.stop=stop-run", "task.act.unhold=resume-run", "tasks.add=file-task", "tasks.fast=build-now",
    // Solo-workbench T4: one's own live terminal; terminals.ts admits a local owner only while the install is solo.
    "term.agent-install=agent-install", "term.agent-sign-in=agent-sign-in", "term.cancel-switch=take-over", "term.close=take-over", "term.remove=take-over", "term.start=take-over", "welcome.sample=add-project", "work.move-to-roadmap.preview=read", "work.move-to-roadmap=roadmap-manage",
  ]);
  // The engine API's Automations read is a console GET like the others (a read), never an edge row.
  expect(ROUTES.find(row => row.id === "engine.automations")).toMatchObject({ stage: "console", method: "GET", local: "allow", localAct: "read" });
  // So is its Projects read (the Mac app's project list and the repositories it could add).
  expect(ROUTES.find(row => row.id === "engine.projects")).toMatchObject({ stage: "console", method: "GET", local: "allow", localAct: "read" });
  // Every console GET is a read.
  for (const row of ROUTES.filter(one => one.stage === "console" && !isWrite(one.method))) expect([row.local, row.localAct], row.id).toEqual(["allow", "read"]);
});

test("every edge row is in the inventory map, and the map names only edge rows", () => {
  const edges = ROUTES.filter(row => row.stage === "edge").map(row => row.id).sort();
  expect(Object.keys(EDGE_LOCAL).sort()).toEqual(edges);
  for (const [id, mark] of Object.entries(EDGE_LOCAL)) expect(mark.why.length, id).toBeGreaterThan(5);
  // The edge rows a cookie reaches with authority are decided deny; their adapters refuse a local owner themselves.
  for (const id of ["edge.team-read", "edge.team-send", "edge.oauth-authorize", "edge.oauth-consent", "edge.google-callback", "edge.connect-callback"]) expect(EDGE_LOCAL[id]?.local, id).toBe("deny");
});

test("the WebSocket upgrade listeners in the server's source are exactly the known three, each narrowed", () => {
  const found: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) { if (name !== "browser") walk(path); continue; }
      if (!/\.tsx?$/.test(name) || /\.test\.tsx?$/.test(name)) continue;
      for (const line of readFileSync(path, "utf8").split("\n")) if (/\bon\(\s*["']upgrade["']/.test(line)) found.push(`${path}: ${line.trim().slice(0, 60)}`);
    }
  };
  walk(join(import.meta.dirname, ".."));
  // The console's own: the terminals' (a local owner only on a solo install). The phone's direct path
  // (companion/direct-server.ts): its own HTTP server, never the console's, dropping any peer outside loopback, LAN and
  // tailnet ranges before HTTP is parsed, taking no bearer token, and admitting only a Noise handshake for a pairing or
  // a paired device. The reference relay (companion/relay-server.ts): self-hosting and tests only — the console never
  // starts it.
  expect(found).toHaveLength(3);
  expect(found.filter(one => one.includes("server/terminals.ts"))).toHaveLength(1);
  expect(found.filter(one => one.includes("companion/direct-server.ts"))).toHaveLength(1);
  expect(found.filter(one => one.includes("companion/relay-server.ts"))).toHaveLength(1);
  const companion = (file: string) => readFileSync(join(import.meta.dirname, "..", "companion", file), "utf8");
  expect(companion("service.ts")).not.toContain("startReferenceRelay(");
  expect(companion("access.ts")).not.toContain("startReferenceRelay(");
  const direct = companion("direct-server.ts");
  expect(direct).toContain('createTcpServer({ pauseOnConnect: true }, (socket: Socket) => {\n    const address = addressOf(socket);\n    if (!directPeerAllowed(address)');
  expect(direct).not.toMatch(/\bserver\.listen\(/); // HTTP only ever gets sockets the TCP server admitted
  expect(direct).toContain("req.headers.authorization !== undefined");
  expect(direct).toContain('url.pathname !== "/v1/direct"');
});

test("every lead proposal kind and chat operation is decided, and the decisions agree", () => {
  const kinds = ["task", "next", "reserve", "hold", "unhold", "steer", "scope", "cancel", "answer", "repair", "agents", "review", "control", "task_action", "action"];
  expect(Object.keys(LOCAL_OWNER_PROPOSALS).sort()).toEqual([...kinds].sort());
  expect(Object.keys(PROPOSAL_LOCAL_ACTS).sort()).toEqual([...kinds].sort());
  for (const kind of kinds) {
    const act = PROPOSAL_LOCAL_ACTS[kind as keyof typeof PROPOSAL_LOCAL_ACTS];
    if (kind === "action" || kind === "task_action") expect(act, kind).toBeNull();
    else expect(act !== null, kind).toBe(LOCAL_OWNER_PROPOSALS[kind as keyof typeof LOCAL_OWNER_PROPOSALS] === "allow");
    if (act !== null) expect(localOwnerMayConfirm(kind, act), kind).toBe(true);
  }
  expect(Object.keys(CHAT_ACTION_LOCAL_ACTS).sort()).toEqual(Object.keys(CHAT_ACTIONS).sort());
  expect(Object.keys(CHAT_TASK_ACTION_LOCAL_ACTS).sort()).toEqual(Object.keys(CHAT_TASK_ACTIONS).sort());
  expect(Object.entries(CHAT_ACTION_LOCAL_ACTS).filter(([, act]) => act !== null).sort()).toEqual([
    ["code_map_switch", "code-map-switch"], ["direct_chat_promote", "file-task"], ["direct_chat_reply", "direct-chat-send"], ["direct_chat_ship", "direct-chat-ship"], ["direct_chat_start", "direct-chat-start"],
    ["lesson_decide", "reduce-learning"], ["plugin_install", "skill-library"], ["release_start", "start-release"], ["result_accept", "complete-task"], ["roadmap_promote", "file-task"], ["roadmap_update", "roadmap-manage"], ["scope_approve", "approve-plan"], ["suggestion_not_now", "dismiss-suggestion"], ["task_cancel", "stop-run"], ["task_handoff", "change-task-agents"], ["task_resume", "resume-run"],
    // A Start card is the fast start's own act: the console's tasks.fast route, said in chat.
    ["task_start", "build-now"], ["trial_stop", "trial-stop"], ["workflow_orchestrate", "file-task"]]);
});

test("every declared CLI command is marked for the local owner, and no mark names a missing command", () => {
  expect([...LOCAL_POLICY.keys()].sort()).toEqual([...GUIDE_INVOCATIONS].sort());
  expect(LOCAL_ALLOWED_INVOCATIONS.filter(one => !GUIDE_INVOCATIONS.includes(one))).toEqual([]);
  for (const [invocation, mark] of LOCAL_POLICY) if (mark.local === "allow") expect(LOCAL_OWNER_ACTS, invocation).toContain(mark.act);
  // Never a credential, people, policy or machine command. (`config set` is the local owner's since 2026-12-02 for the
  // phase agents only, as Settings → Models; its spend settings refuse it: operate.ts configCommand.)
  for (const invocation of ["tokens create", "people invite", "approver add", "mode set", "lead token", "up", "serve", "release", "update", "keys set", "project check-access"]) {
    if (LOCAL_POLICY.has(invocation)) expect(LOCAL_POLICY.get(invocation), invocation).toEqual({ local: "deny" });
  }
});

// ---- GET writes nothing beyond the allowlist (plan C1 N1) ------------------------------------------------------------

let world: QuietWorld;
beforeEach(async () => { world = await openQuietWorld(() => {}); });
afterEach(async () => { vi.restoreAllMocks(); await world.close(); });

/**
 * Every table, hashed, but the allowlisted writes: a session's last-seen touch, and a review's ceremony nonce. And the
 * bookkeeping no authority rides on: the request budget's counters, a slow request's timeline, the action ledger's
 * hash-chain seals of entries already written (the ledger page seals before it reads, ledger-chain.ts), and the
 * workspace's content revision those writes bump (a cache key).
 */
function snapshot(): Record<string, string> {
  const store = world.store.raw();
  const tables = store.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all().map(row => String(row["name"]))
    .filter(name => !["ceremony_nonce", "request_budget_usage", "latency_timeline", "ledger_seal"].includes(name));
  return Object.fromEntries(tables.map(table => {
    const rows = store.prepare(`SELECT * FROM "${table}"`).all().filter(row => !(table === "service_cursor" && row["key"] === "workspace-content:v1")).map(row => {
      if (table !== "web_session") return row;
      const { last_seen: _seen, ...kept } = row;
      return kept;
    });
    return [table, createHash("sha256").update(JSON.stringify(rows)).digest("hex")];
  }));
}

test("every GET row, with a signed-in cookie and no key: the table diff holds only the session touch and a ceremony nonce", async () => {
  const { cookie } = await world.signIn();
  // A finished run whose opening used to write the seen mark (now the keyed POST /agents/seen) and an agent page that
  // used to take a watch lease (now POST /agents/watch).
  await new Promise(done => setTimeout(done, 200));
  const sweep = world.store.sweepStaleLeadTurns.bind(world.store);
  vi.spyOn(world.store, "sweepStaleLeadTurns").mockImplementation(now => inReadOnlyRequest() ? sweep(now) : 0);
  const rows = ROUTES.filter(row => row.method !== "POST" && row.id !== "live");
  const found: string[] = [];
  for (const row of rows) {
    const before = snapshot();
    const answer = await world.send(row.sample, "GET", { cookie });
    await new Promise(done => setTimeout(done, 10));
    const after = snapshot();
    const changed = Object.keys(after).filter(key => before[key] !== after[key]);
    if (changed.length > 0) found.push(`GET ${row.sample} (${row.id}) ${answer.status}: ${changed.join(", ")}`);
  }
  expect(found).toEqual([]);
}, 60_000);
