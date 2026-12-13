import type { COMMAND_TITLES, CommandDescription } from "../contracts/commands.js";
import type { REMOTE_TUI_COMMANDS } from "../contracts/terminal-connection.js";
import { contractRow, fileArguments } from "../remote-command.js";
import { TEAM_MUTATIONS } from "../team-contract.js";
import { ROUTES } from "../server/route-table.js";

type Minimum = CommandDescription["minimum"];
type ClientScope = Extract<Minimum, { kind: "client" }>["scope"];
type Passkey = Extract<Minimum, { kind: "paired" }>["passkey"];
type RemoteCommand = typeof REMOTE_TUI_COMMANDS[number];
type Fallback = "open-in-browser" | "not-offered";
type Client = { kind: "client"; module: string };
type Local = "cookie" | "socket" | Client | Fallback;
type Remote = Fallback | Client
  | { kind: "read" | "handoff"; route: string; minimum: Minimum }
  | { kind: "cli"; command: RemoteCommand; flags: string[]; minimum: Minimum };
type Phone = Fallback | Client | { kind: "rpc"; method: string; minimum: Minimum };
type Slash = { mode: "open" | "card" | "draft" | "client"; aliases: string[] } | "not-offered";
type Adapters = {
  "web-local": Local;
  "mac-local": Local;
  "mac-remote": Remote;
  "tui-local": Local;
  "tui-remote": Remote;
  ios: Phone;
  "/": Slash;
};
type Entry =
  | { status: "planned"; plan: string; aliases: string[] }
  | { status: "owned"; owner: string; minimum: Minimum; availability: string; adapters: Adapters };

const routes = new Map(ROUTES.map(row => [row.id, row]));
function admission(id: string, mutation = false): Minimum {
  const row = routes.get(id);
  if (!row || row.retired) throw new Error(`Missing command owner ${id}`);
  const scope = mutation && (row.scope === "none" || row.scope === "read") ? "act" : row.scope;
  const { role, roleBrowser, callers, viewer, freshness, project, limited, needsProject, local, localAct, proof } = row;
  return { kind: "route", scope, role, roleBrowser, callers: [...callers], viewer, freshness,
    project, limited, needsProject, local, localAct, proof };
}

const browser = "open-in-browser";
const off = "not-offered";
const client = (module: string): Client => ({ kind: "client", module });
const read = (route: string): Remote => ({ kind: "read", route, minimum: admission(route) });
const handoff = (route: string): Remote => ({ kind: "handoff", route, minimum: admission(route) });
function cli(command: RemoteCommand, ...flags: string[]): Remote {
  const argv = command.split(" ");
  const row = contractRow(argv);
  if (row?.invocation !== command || row.mode !== "yes") return browser;
  const inputs = flags.flatMap(flag => [flag, "value"]);
  if ("problem" in fileArguments([...argv, "task", ...inputs], row)) return browser;
  return { kind: "cli", command, flags, minimum: admission("edge.cli", row.mutation !== "none") };
}
const rpc = (method: string, scope: "read" | "act", passkey: Passkey = "none"): Phone =>
  ({ kind: "rpc", method, minimum: { kind: "paired", scope, passkey } });
const open = (...aliases: string[]): Slash => ({ mode: "open", aliases });
const card = (...aliases: string[]): Slash => ({ mode: "card", aliases });
const draft = (...aliases: string[]): Slash => ({ mode: "draft", aliases });
const local = (...aliases: string[]): Slash => ({ mode: "client", aliases });

function adapters(slash: Slash, remote: Remote = browser, ios: Phone = browser, overrides: Partial<Adapters> = {}): Adapters {
  return {
    "web-local": "cookie", "mac-local": "cookie", "mac-remote": remote,
    "tui-local": "cookie", "tui-remote": remote, ios, "/": slash, ...overrides,
  };
}

function route(owner: string, availability: string, via: Adapters): Entry {
  const mutation = owner === "edge.team-send" && TEAM_MUTATIONS["create-conversation"];
  return { status: "owned", owner, minimum: admission(owner, mutation), availability, adapters: via };
}

function device(owner: string, scope: ClientScope, availability: string, slash: Slash, via: Partial<Adapters>): Entry {
  return {
    status: "owned", owner, minimum: { kind: "client", scope }, availability,
    adapters: adapters(slash, off, off, { "web-local": off, "mac-local": off, "tui-local": off, ...via }),
  };
}

const planned = (plan: string, ...aliases: string[]): Entry => ({ status: "planned", plan, aliases });
const library = (...aliases: string[]) => planned("Library", ...aliases);
const macStore = "mac/Sources/ToolrollApp/WorkbenchStore.swift";
const macCanvas = "mac/Sources/ToolrollApp/CanvasWorkspaceView.swift";
const tuiSettings = client("tui/crates/toolroll-tui/src/settings.rs");
const macHistory = client(macStore);
const webHistory = client("Window.history");
const historyAdapters = {
  "web-local": webHistory, "mac-local": macHistory, "mac-remote": macHistory,
};
const noTui = { "tui-local": off, "tui-remote": off } as const;
const phoneModels = rpc("models.set.v1", "act", "live");
const modelRule = "Operator, current scope and state digest, eligible provider and role. Review repair changes. Phone choices require a subscription provider and live passkey.";
const checks = "Browser approver, visible result and exact commit, approved check, no demo. Recheck the local owner's eligibility.";
const flowRule = "Browser approver with access to this flow and its specific trigger.";
const chatPrompt = (alias: string) => route("engine.chat.send",
  "Use CHAT_COMMANDS in src/browser/chat-cards.tsx for the visible thread. Send only through an active lead session with current terms.",
  adapters(draft(alias), browser, rpc("chat.send", "act")));

export const COMMAND_INVENTORY: Readonly<Record<keyof typeof COMMAND_TITLES, Entry>> = {
  "nav.home": route("home", "Only work in the caller's visible projects.",
    adapters(open("/home"), read("work.rows"), rpc("work.rows", "read"))),
  "nav.library": route("library.page", "Filter by item access, including explicit General shares.", adapters(open("/library"))),
  "nav.chat": route("chat.page", "Own thread or admitted room. Phone chat requires an approver.",
    adapters(open("/chat"), read("engine.chat"), rpc("chat.read", "read"))),
  "nav.agents": route("agents", "Filter agent and project details to current access.", adapters(open("/agents"))),
  "nav.settings": route("settings.page", "Admit the requested section separately in src/server/settings-sections.ts.",
    adapters(open("/settings"), browser, browser, { "tui-local": tuiSettings, "tui-remote": tuiSettings })),
  "nav.open": route("search", "Only visible search results. Recheck the selected destination's admission.", adapters(open("/open"))),
  "nav.find": route("search", "Filter the collection with workAccess in src/server/pages.ts.", adapters(open("/find"))),
  "nav.activity": route("activity", "Filter activity to visible projects.", adapters(open("/activity"))),
  "nav.back": device(macStore + "#goBack", "none", "A previous destination is still accessible.", off, historyAdapters),
  "nav.forward": device(macStore + "#goForward", "none", "A later destination is still accessible.", off, historyAdapters),
  "nav.new-window": planned("Commands C3, separate thread windows"),

  "task.new": route("tasks.add", "Visible project and valid task details. Filing grants no build approval.",
    adapters(card("/new", "/task"), cli("task add", "--repo", "--key"), rpc("task.create", "act"))),
  "task.approve": route("task.act.approve", "Waiting plan, browser approver, current form digest and one-use nonce. Recheck local and phone approval eligibility.",
    adapters(open("/approve"), browser, rpc("task.approve", "act", "policy"))),
  "task.send-back": route("run.act.comment", "Browser approver, intent revise, current run, exact source and feedback. Keep revision approval separate.",
    adapters(card("/revise", "/back"), cli("task revise", "--feedback", "--run", "--source", "--key"), rpc("task.revise", "act"))),
  "task.complete": route("task.act.complete", "Current result receipt and run, with completion confirmed by the person.",
    adapters(open("/complete", "/accept"), cli("task complete", "--digest"), rpc("task.accept", "act", "policy"))),
  "task.stop": route("task.act.stop", "Browser approver and exact live run. Report Stop requested until the run acknowledges.",
    adapters(card("/stop"), cli("task stop", "--run"), rpc("task.stop", "act"))),
  "task.resume": route("task.act.resume", "Browser approver, exact stopped run, current digest and one-use confirmation. Phone uses the stopped-run approval.",
    adapters(card("/resume"), cli("task resume", "--run"), rpc("task.resume", "act", "policy"))),
  "task.pause": route("task.act.pause", "Browser approver, live build taking notes and exact run and request IDs.",
    adapters(card("/pause-task"), browser, rpc("task.pause", "act"))),
  "task.retry": route("task.act.requeue", "Retryable attempt with current run and plan digest. Keep holds and approvals.",
    adapters(card("/retry"), cli("task requeue"), rpc("task.requeue", "act"))),
  "task.plan": route("task.act.plan", "Eligible unclaimed task or current planning incident and source. Planning grants no build approval. Phone requires a planning incident.",
    adapters(card("/plan"), browser, rpc("task.plan", "act"))),
  "task.steer": route("task.act.steer", "Browser approver and a current task accepting this note. Keep the request ID.",
    adapters(card("/steer", "/note"), cli("task steer", "--note", "--key"), rpc("task.steer", "act"))),
  "task.run-checks": route("run.act.checks", checks + " Use the quick check.", adapters(card("/checks"))),
  "task.run-full-checks": route("run.act.checks", checks + " Use level full.", adapters(card("/checks full"))),
  "task.land": route("task.act.land", "Current accepted result and exact landing preview. Exclude pull request projects.",
    adapters(open("/land"), browser, rpc("task.land", "act", "live"))),
  "task.release": route("release.start", "Managed visible project, branch and version accepted by startReleaseAction. Approval follows separately.",
    adapters(open("/release"))),
  "release.review": route("task.release", "Visible release task and current release card. Reading never approves.",
    adapters(open("/release review"), browser, rpc("release.card", "read"))),
  "release.approve": route("task.act.approve", "Release sheet only, via approveFromSheet in src/server/tasks.ts. Current card digest, nonce and release proof.",
    adapters(open("/release approve"), browser, rpc("release.approve", "act", "live"))),
  "release.continue": route("task.release.go-on", "Recheck the waiting release and the person's fresh confirmation.", adapters(card("/release continue"))),
  "task.hold": route("task.act.hold", "No manual hold yet. Use a valid reason.", adapters(card("/hold"), cli("task hold", "--reason"))),
  "task.unhold": route("task.act.unhold", "Same manual hold on an unfinished task. Leave other holds in place.",
    adapters(card("/hold"), cli("task unhold"), rpc("task.unhold", "act"))),
  "task.cancel": route("task.act.cancel", "Confirm the displayed task state and latest run together. Phone decline only for unstarted, unapproved tasks.",
    adapters(card("/cancel"), browser, rpc("task.decline", "act"))),
  "task.handoff": route("engine.tasks.handoff", "Current handoff preview for an eligible task and agent.", adapters(card("/handoff"))),
  "task.assign": route("edge.task-handoff-person", "Approver and teammate with access to the current task's project. Use src/multiplayer-handoff.ts.",
    adapters(card("/assign"), handoff("edge.task-handoff-person"))),
  "task.ask-approval": route("edge.approval-ping", "Act token for an approver and a visible task waiting for approval. A ping never approves.",
    adapters(card("/ping"), handoff("edge.approval-ping"), off, { "web-local": off, "mac-local": off, "tui-local": off })),
  "task.diff": route("task.diff", "Only visible changes for this result.", adapters(open("/diff"), read("task.diff"), rpc("task.diff", "read"))),
  "task.log": route("task.result", "Visible result with saved check output.", adapters(open("/log"), browser, rpc("task.result", "read"))),
  "task.cost": route("spend", "Only recorded costs within the operator's selected scope.", adapters(open("/cost"))),
  "task.move-to-roadmap": route("task.act.move-to-roadmap", "Confirm the same eligible task and destination project as the preview.",
    adapters(card("/roadmap"), browser, browser, { "tui-local": browser })),

  "roadmap.new": route("engine.roadmap.create", "Visible board and project, valid initial fields.",
    adapters(card("/roadmap new"), browser, rpc("roadmap.item.create", "act"), { "tui-local": browser })),
  "roadmap.promote": route("engine.roadmap.promote", "Current promotion preview for the visible item and destination project.",
    adapters(card("/roadmap promote"), browser, rpc("roadmap.promote", "act"), { "tui-local": browser })),
  "roadmap.filter": route("roadmap.page", "Apply only supported filters to the visible board.",
    adapters(open("/roadmap filter"), browser, rpc("roadmap.board", "read"))),
  "roadmap.layout": route("roadmap.page", "Switch the visible board or list in src/browser/views/roadmap-view.tsx. Do not save a view.",
    adapters(open("/roadmap layout"), browser, rpc("roadmap.board", "read"))),
  "agent.set": route("settings.models-agent", modelRule, adapters(card("/agent"), browser, phoneModels)),
  "model.set": route("settings.models-agent", modelRule, adapters(card("/model"), browser, phoneModels)),
  "lead.provider": route("engine.lead.provider", "Eligible lead provider for the selected scope. Phone uses the lead role and subscription providers only.",
    adapters(card("/lead-model"), browser, phoneModels)),
  "agent.sign-in": route("term.agent-sign-in", "Operator on this computer, supported sign-in program and terminal start checks.", adapters(open("/signin"))),
  "fleet.show": route("agents.live", "Filter live sessions to visible projects.",
    adapters(open("/fleet", "/live"), read("agents.live"), rpc("agents.live", "read"))),
  "flow.run": route("flow.trigger.press", flowRule + " Must allow manual runs.", adapters(card("/flow run"), browser, browser, { "tui-local": browser })),
  "flow.pause": route("flow.trigger.pause", flowRule + " Must be active.", adapters(card("/flow pause"), browser, browser, { "tui-local": browser })),
  "flow.resume": route("flow.trigger.resume", flowRule + " Must be paused.", adapters(card("/flow resume"), browser, browser, { "tui-local": browser })),

  "chat.status": chatPrompt("/status"),
  "chat.next": chatPrompt("/next"),
  "chat.summary": chatPrompt("/summary"),
  "chat.risks": chatPrompt("/risks"),
  "chat.ask": device("src/browser/lead-chat.tsx#suggest", "act", "Editable thread only. Insert a draft and leave sending to the composer.",
    draft("/ask"), { "web-local": client("src/browser/lead-chat.tsx"), "mac-local": browser, "tui-local": browser,
      ios: client("ios/ToolrollCompanion/LeadChatModel.swift") }),
  "chat.new-thread": route("edge.team-send", "The create-conversation operation requires act access to the selected lead and every named project.",
    adapters(card("/thread"))),
  "chat.direct": route("direct-chat.start", "Operator, available Direct Chat host, admitted project and provider, confirmed terms.",
    adapters(open("/direct"))),
  "chat.page": planned("Library 1B, page cards in Chat v2", "/page"),
  "chat.task-from-message": route("tasks.add", "Open the task sheet with the exact visible message. Confirm the project and text before filing.",
    adapters(open("/totask"), cli("task add", "--repo", "--key"), rpc("task.create", "act"))),
  "chat.attach": route("chat.attachments", "Editable thread and valid attachment. Phone requires chat.attach.v1 and upload begin, part and finish.",
    adapters(draft("/attach"), off, rpc("chat.upload.begin", "act"), noTui)),

  "lib.new-page": library("/doc", "/page new"),
  "lib.new-deck": library("/deck"),
  "lib.share": library("/share"),
  "lib.comment": library("/comment"),
  "lib.suggest": library("/suggest"),
  "lib.accept": library("/accept-all"),
  "lib.reject": library(),
  "lib.refresh": library("/refresh"),
  "lib.freeze": library("/freeze"),
  "lib.history": library("/history"),
  "lib.present": library("/present"),
  "lib.export": library("/export"),
  "canvas.capture": route("engine.canvas.capture", "Approved capture target, current project access and capture checks.",
    adapters(card("/capture"), browser, browser, noTui)),
  "canvas.pin": device(macCanvas + "#handleCanvasToolShortcut", "act", "Editable board and current capture. Phone requires canvas.v3 for capture-bound pins.",
    local("/pin"), { "mac-local": client(macCanvas), ios: rpc("canvas.pin.create", "act") }),
  "canvas.compare": device(macCanvas + "#handleCanvasToolShortcut", "read", "Visible board with a baseline and current capture.",
    local("/compare"), { "mac-local": client(macCanvas) }),
  "file.open": library("/file"),
  "file.reveal": library(),
  "file.open-in-editor": library("/edit"),
  "file.upload": library("/upload"),

  "term.open": route("term.start", "Operator, supported program, admitted project and terminal start proof. A terminal page alone cannot start one.",
    adapters(open("/terminal", "/term"))),
  "term.flip": device(macStore + "#toggleTaskTerminalMode", "read", "A focused task with an attached terminal. Starting one requires term.start.",
    local("/flip"), { "mac-local": client(macStore) }),
  "term.drawer": device(macStore + "#inspectorTab", "read", "Show the terminal inspector without starting a terminal.",
    off, { "mac-local": client(macStore) }),
  "term.release": route("term.socket", "Current controller of the attached terminal. Use the release-control frame in src/server/terminals.ts.",
    adapters(card("/release-control"), browser, off, { "web-local": "socket", "mac-local": "socket", "tui-local": "socket" })),
  "term.stop-all": planned("Computer use, computer-wide stop", "/stopall"),
  "integration.connect": route("settings.tools-connect-send", "Supported project tool and approved sign-in flow. Finish OAuth in the browser.",
    adapters(open("/connect"), browser, browser, { "tui-local": browser })),
  "integration.disconnect": route("settings.tools-change-send", "Confirm removal of the exact configured tool from this project.",
    adapters(card("/disconnect"), browser, browser, { "tui-local": browser })),
  "integration.status": route("settings.integrations", "Instance access and browser approver for integration health.", adapters(open("/integrations"))),
  "browser.open": route("engine.browser.open", "Instance access, available shared browser and allowed destination.",
    adapters(open("/browser"), browser, browser, { "tui-local": browser })),
  "browser.takeover": route("engine.browser.takeover", "Instance access and current shared browser session.",
    adapters(card("/takeover"), browser, browser, { "tui-local": browser })),
  "computer.permissions": device("mac/Sources/ToolrollApp/PermissionPanel.swift#show", "read",
    "This Mac only. A person grants access in System Settings.", open("/permissions"),
    { "mac-local": client("mac/Sources/ToolrollApp/PermissionPanel.swift") }),
  "computer.stop": planned("Computer use, stop the agent on a computer", "/stop-computer"),

  "theme.set": route("settings.appearance-send", "Own appearance and a supported theme. TUI changes the local preference only.",
    adapters(card("/theme"), tuiSettings, rpc("appearance.save", "act"), { "tui-local": tuiSettings })),
  "appearance.accent": route("settings.appearance-send", "Own appearance and an accent supported by this theme.", adapters(card("/accent"), browser, rpc("appearance.save", "act"))),
  "appearance.density": device(tuiSettings.module + "#Density", "self", "Local compact or comfortable density.",
    local("/density"), { "tui-local": tuiSettings, "tui-remote": tuiSettings }),
  "notify.set": route("settings.notifications-send", "Own notification preference and valid mode. TUI changes local alerts only.",
    adapters(card("/notify"), tuiSettings, browser, { "tui-local": tuiSettings })),
  "spend.show": route("spend", "Only an operator can view instance spend.", adapters(open("/spend"))),
  "spend.budget": route("spend.budget", "Confirm the exact amount and scope with fresh operator proof.",
    adapters(card("/budget"))),
  "update.check": route("settings.updates-check-send", "Allow an operator to check when the update service is configured.", adapters(open("/update"))),
  "update.apply": route("settings.updates-send", "Confirm the offered version, timing and fresh operator proof. Keep the normal update checks.",
    adapters(open("/update"))),
  "password.forget": route("session.forget-password", "Only this cookie session's remembered password, including eligible viewers.",
    adapters(card("/lock"), browser, off)),
  "people.invite": route("people.invite", "Browser approver, fresh credential and explicit role and project selection.",
    adapters(card("/invite"), browser, browser, noTui)),
  "people.revoke": route("people.revoke", "Browser approver, fresh credential and active person. Keep the last approver.",
    adapters(card("/remove-person"), browser, browser, noTui)),
  "presence.follow": planned("Chat v2 V2-G, follow a person", "/follow"),
  "computer.switch": device("ios/ToolrollCompanion/AppState.swift#switchMac", "read", "Switch only to a known paired Mac.",
    local("/mac"), { ios: client("ios/ToolrollCompanion/AppState.swift") }),
  "help.keys": device("src/browser/shortcuts.ts#helpOverlay", "read", "Only shortcuts available in the current context.",
    open("/keys"), { "web-local": client("src/browser/shortcuts.ts"), "mac-local": browser, "tui-local": browser }),
  "help.commands": planned("Commands C7, all commands", "/commands"),
  "help.whats-new": route("settings.updates", "Browser operator with release notes available.", adapters(open("/whatsnew"))),
  "help.feedback": planned("Commands, report a problem", "/feedback"),
};

export const PLANNED_SHORTCUTS = {
  "Leads L1a": ["/lead", "/lead new", "/lead edit", "/lead pause", "/lead resume", "/lead archive", "/lead budget",
    "/lead writes", "/leads pause-all", "/assign-to-lead"],
  "Leads L1b": ["/wake"],
  "Leads L3": ["@lead-name"],
  "Chat v2": ["/aside", "/mute", "/unmute", "/stop", "/rule", "/react", "/reply", "/tray", "/handover"],
} as const;
