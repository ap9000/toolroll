/**
 * The route table's own rules: well formed, each row wins its sample, and every policy class keeps its invariant.
 * What the server does with each row is checked over HTTP (route-policy-http, handler-registry, console-api and
 * serve.bearer-scope tests), generated from the same table.
 */
import { describe, expect, test } from "vitest";
import { assertRouteTable, matchRoute, ROUTES, type RouteDeclaration } from "./route-table.js";
import { RETIRED_ROUTES, SETTINGS_RETIRED, TASK_VIEW_REDIRECTS } from "./retired-routes.js";

const consoleRoutes = ROUTES.filter(route => route.stage === "console");
const edgeRoutes = ROUTES.filter(route => route.stage === "edge");
const ids = (routes: readonly RouteDeclaration[]): string[] => routes.map(route => route.id);
const methodOf = (route: RouteDeclaration): string => route.method === "GET,HEAD" ? "GET" : route.method;
const isWriteMethod = (method: RouteDeclaration["method"]): boolean => method === "POST" || method === "PATCH" || method === "PUT" || method === "DELETE";

// Hand-kept access decisions, independent of ROUTES. Equality catches additions and policy changes as well as removals;
// a deny row must not disappear from the HTTP refusal matrix by silently becoming unscoped/collection/resource.
const LIMITED_ACCESS = {
  'engine.whats-new': 'unscoped',
  'library.page': 'unscoped',
  'canvas.alias': 'unscoped',
  'canvas.item': 'unscoped',
  'engine.library.items': 'unscoped',
  'engine.library.search': 'unscoped',
  'engine.library.item': 'unscoped',
  'engine.library.image': 'unscoped',
  'engine.library.download': 'unscoped',
  'engine.canvas.capture': 'unscoped', 'engine.canvas.status': 'unscoped',
  'code.page': 'self', 'projects.page': 'unscoped', 'projects.project': 'unscoped', 'projects.map': 'unscoped', 'projects.flaky': 'unscoped',
  'home': 'collection', 'engine.commands': 'collection', 'search': 'collection', 'morning': 'collection', 'activity': 'collection', 'inbox': 'collection', 'work': 'collection', 'next': 'collection',
  'archive.page': 'collection', 'work.put-away': 'collection', 'work.put-away.apply': 'collection', 'work.move-to-roadmap.preview': 'collection', 'work.move-to-roadmap': 'collection', 'task.act.archive': 'resource', 'task.act.restore': 'resource', 'task.act.move-to-roadmap': 'resource',
  'board': 'collection', 'review': 'collection', 'ledger': 'unscoped', 'done': 'collection',
  // Retired pages (P1.4) admit exactly as their target, Tasks, does; a push's /n/<n> resolves under the viewer's own access.
  'queue': 'collection', 'workbench': 'collection', 'tasks.archive': 'collection', 'n.task': 'unscoped',
  'people.page': 'unscoped', 'tasks': 'collection', 'tasks.new': 'collection', 'welcome': 'collection',
  'task.page': 'resource', 'task.evidence': 'resource',
  // The engine API (solo-workbench plan A0): each read admitted as the page it mirrors (Work, the task page, the Live grid).
  'work.rows': 'collection', 'engine.decide.deck': 'collection', 'task.steps': 'resource', 'task.conversation': 'resource', 'task.approval': 'resource', 'task.diff': 'resource', 'task.result': 'resource', 'agents.live.run': 'unscoped', 'agents.live.run.diff': 'unscoped', 'agents.live.thread': 'unscoped', 'agents.live.thread.diff': 'unscoped', 'agents.live.threads': 'unscoped', 'agents.live.thread.answer': 'unscoped', 'agents.live.thread.start': 'unscoped', 'agents.live.thread.turn': 'unscoped', 'agents.live.thread.stop': 'unscoped', 'agents.live.thread.end': 'unscoped', 'agents.live.thread.ship': 'unscoped', 'agents.live.thread.ship-cancel': 'unscoped', 'agents.live.thread.ship-send-back': 'unscoped', 'agents.live.thread.save': 'unscoped', 'engine.hello': 'unscoped', 'engine.agents': 'unscoped', 'engine.agents-attest': 'unscoped', 'engine.agents-check': 'unscoped', 'engine.models': 'unscoped', 'api.panels.list': 'unscoped', 'engine.panels.list': 'unscoped', 'api.pages.list': 'unscoped', 'api.pages.create': 'unscoped', 'api.pages.data': 'unscoped', 'api.pages.roadmap-backlinks': 'unscoped', 'api.pages.read': 'unscoped', 'api.pages.update': 'unscoped', 'api.pages.backlinks': 'unscoped', 'api.pages.embeds': 'unscoped', 'api.pages.link': 'unscoped', 'api.pages.attach': 'unscoped', 'api.canvas.pages.list': 'unscoped', 'api.canvas.pages.create': 'unscoped', 'api.canvas.pages.data': 'unscoped', 'api.canvas.pages.roadmap-backlinks': 'unscoped', 'api.canvas.pages.read': 'unscoped', 'api.canvas.pages.update': 'unscoped', 'api.canvas.pages.backlinks': 'unscoped', 'api.canvas.pages.embeds': 'unscoped', 'api.canvas.pages.link': 'unscoped', 'api.canvas.pages.attach': 'unscoped', 'engine.canvas.pages.list': 'unscoped', 'engine.canvas.pages.create': 'unscoped', 'engine.canvas.pages.data': 'unscoped', 'engine.canvas.pages.roadmap-backlinks': 'unscoped', 'engine.canvas.pages.read': 'unscoped', 'engine.canvas.pages.update': 'unscoped', 'engine.canvas.pages.backlinks': 'unscoped', 'engine.canvas.pages.embeds': 'unscoped', 'engine.canvas.pages.link': 'unscoped', 'engine.canvas.pages.attach': 'unscoped', 'api.directions.list': 'unscoped', 'api.directions.add': 'unscoped', 'api.directions.update': 'unscoped', 'api.directions.remove': 'unscoped', 'engine.directions.list': 'unscoped', 'engine.directions.add': 'unscoped', 'engine.directions.update': 'unscoped', 'engine.directions.remove': 'unscoped', 'api.tasks.handoff-preview': 'unscoped', 'engine.tasks.handoff-preview': 'unscoped', 'api.tasks.overview': 'unscoped', 'engine.tasks.overview': 'unscoped', 'api.tasks.handoff': 'unscoped', 'engine.tasks.handoff': 'unscoped', 'engine.chat': 'conversation', 'engine.chat.crew': 'unscoped', 'engine.chat.tray': 'collection', 'engine.chat.thread': 'unscoped', 'engine.chat.thread-read': 'unscoped', 'engine.chat.tray-draft': 'unscoped', 'engine.chat.tray-draft-remove': 'unscoped',
  // One-tap release approval: the sheet and the push's locator are each one task's own page, admitted by its project.
  // Roadmap: pages and Engine API endpoints filter every row to the viewer's admitted repositories.
  'roadmap.page': 'unscoped', 'roadmap.item': 'unscoped', 'engine.roadmap.board': 'unscoped', 'engine.roadmap.ranked': 'unscoped', 'engine.roadmap.propose-reorder': 'unscoped', 'engine.roadmap.batch': 'unscoped', 'engine.roadmap.column': 'unscoped',
  'engine.roadmap.item': 'unscoped', 'engine.roadmap.events': 'unscoped', 'engine.roadmap.schema': 'unscoped',
  'engine.roadmap.views-list': 'unscoped', 'engine.roadmap.filter-preview': 'unscoped', 'engine.roadmap.import': 'unscoped',
  'engine.roadmap.split': 'unscoped', 'engine.roadmap.create': 'unscoped', 'engine.roadmap.bulk': 'unscoped', 'engine.roadmap.update': 'unscoped',
  'engine.roadmap.move': 'unscoped', 'engine.roadmap.labels': 'unscoped', 'engine.roadmap.deps': 'unscoped',
  'engine.roadmap.comments': 'unscoped', 'engine.roadmap.link': 'unscoped', 'engine.roadmap.promote-preview': 'unscoped',
  'engine.roadmap.promote': 'unscoped', 'engine.roadmap.views': 'unscoped', 'engine.roadmap.views-delete': 'unscoped', 'engine.roadmap.config': 'unscoped',
  'task.release': 'resource', 'release.locate': 'resource', 'release.start': 'collection',
  'ledger.export': 'unscoped', 'runs': 'collection', 'menu': 'collection',
  'run.page': 'resource', 'run.evidence': 'resource',
  'flows.new': 'resource', 'flows.gallery': 'resource', 'flows.page': 'resource',
  // The engine API's Automations read, admitted as /flows is.
  'engine.automations': 'resource',
  'engine.workflows': 'collection', 'engine.workflow': 'collection',
  // The engine API's Projects read, admitted as /projects is.
  'engine.projects': 'unscoped',
  'flow.insights': 'resource', 'flow.scripts': 'resource', 'flow.export': 'resource', 'flow.page': 'resource',
  'recipes': 'collection', 'recipes.run': 'collection', 'recipes.start': 'collection',
  'recipes.new': 'collection', 'recipes.edit': 'collection', 'recipes.from-task': 'collection',
  'recipes.preview': 'collection', 'recipes.export': 'collection', 'routines': 'collection',
  'chat.page': 'conversation', 'chat.legacy-cost': 'conversation', 'chat.attachments': 'unscoped', 'routine.page': 'resource', 'chat.action': 'proposal',
  'settings.skills': 'unscoped', 'settings.flows': 'collection', 'settings.knowledge': 'unscoped',
  'settings.learning': 'unscoped', 'settings.telegram': 'self', 'settings.page': 'unscoped', 'settings.whats-new': 'unscoped',
  'settings.group-general': 'unscoped', 'settings.group-agents': 'unscoped', 'settings.group-alerts': 'unscoped', 'settings.group-projects': 'unscoped', 'settings.group-access': 'unscoped', 'settings.group-system': 'unscoped', 'settings.group-advanced': 'unscoped', 'settings.group-computers': 'unscoped',
  // Settings change documents (settings plan v2 §2.2) carry their section's own policy; the handler admits the section again.
  'settings.change.local-mode': 'unscoped', 'settings.change.register-computer': 'unscoped', 'settings.change.just-me': 'unscoped', 'settings.change.owner-mode': 'unscoped', 'settings.change.task-sizing': 'unscoped', 'settings.change.flexible': 'unscoped',
  'settings.change.flexible-sign-in': 'unscoped', 'settings.change.flexible-sign-in-check': 'unscoped', 'settings.change.flexible-sign-in-clear': 'unscoped',
  // Your own Claude sign-in for threads: a project-limited approver keeps their own.
  'settings.flexible-sign-in': 'self', 'settings.flexible-sign-in-check': 'self', 'settings.flexible-sign-in-clear': 'self',
  'decision.page': 'resource', 'decision.evidence': 'resource', 'code.act-other': 'self', 'code.answer-send': 'self', 'code.changes': 'self', 'code.continue-send': 'self',
  'code.other': 'self', 'code.changes-read': 'self', 'code.ship-preview': 'self', 'code.recover-send': 'self', 'code.resume-send': 'self', 'code.send-send': 'self',
  // Lead sweeps: the handler shows and acts only on a sweep in a project the reader can see.
  'sweep.page': 'unscoped', 'sweep.cancel-rest': 'unscoped',
  // Start a builder (S4): where Connect a builder leads; the handler shows only a visible project.
  'start-builder': 'unscoped',
  'code.session': 'self', 'code.ship': 'self', 'code.ship-send': 'self', 'code.start': 'self', 'code.state': 'self', 'code.stop-send': 'self',
  'settings.skills-revise': 'unscoped', 'settings.skills-import': 'unscoped', 'settings.skills-change': 'unscoped', 'settings.skills-library': 'unscoped',
  'flows.gallery-create': 'resource', 'flows.create': 'resource', 'flows.import': 'resource',
  'flow.archive': 'resource', 'flow.cards': 'resource', 'flow.run': 'resource', 'flow.save': 'resource', 'flow.triggers': 'resource', 'flow.card.assign': 'resource', 'flow.card.cancel': 'resource', 'flow.card.comment': 'resource',
  'flow.card.decide': 'resource', 'flow.card.move': 'resource', 'flow.card.watch': 'resource',
  // Turning browser use off lowers authority: any approver on the flow's project; allowing it needs instance access.
  'flow.browser-off': 'resource',
  'flow.trigger.pause': 'resource', 'flow.trigger.resume': 'resource', 'flow.trigger.remove': 'resource',
  'flow.trigger.check': 'resource', 'flow.trigger.press': 'resource', 'flow.trigger.renew': 'resource',
  'flow.trigger.secret': 'resource', 'flow.trigger.setup': 'resource', 'flow.trigger.sender': 'resource', 'flow.trigger.dropped': 'resource', 'flow.trigger.scope': 'resource', 'flow.trigger.share': 'resource', 'flow.trigger.unshare': 'resource',
  'settings.flows-on': 'collection', 'settings.integrations-youiyoux': 'collection', 'settings.knowledge-refresh': 'unscoped',
  'settings.knowledge-change': 'unscoped', 'settings.learning-change': 'unscoped',
  'settings.telegram-retry': 'self', 'settings.chat-approval-confirm': 'self',
  'settings.chat-approval-save': 'self', 'settings.chat-approval-off': 'self',
  'settings.telegram-pair': 'self', 'settings.telegram-unpair': 'self',
  'settings.passkeys': 'self', 'settings.passkeys-options': 'self', 'settings.passkeys-add': 'self', 'settings.passkeys-rename': 'self', 'settings.passkeys-remove': 'self',
  'settings.phone': 'self', 'settings.phone-pairing': 'self', 'settings.phone-rename': 'self', 'settings.phone-pair': 'self', 'settings.phone-confirm': 'self', 'settings.phone-cancel': 'self', 'settings.phone-lock': 'self', 'settings.phone-remove': 'self', 'settings.phone-approvals': 'self', 'settings.phone-passkey-enable': 'self', 'settings.phone-passkey-revoke': 'self',
  'projects.select': 'unscoped', 'agents': 'unscoped', 'agents.live': 'unscoped', 'agents.live.read': 'unscoped', 'agents.seen': 'unscoped', 'agents.watch': 'unscoped', 'tasks.add': 'collection', 'tasks.fast': 'collection', 'task.act.keep-grown': 'resource', 'task.act.follow-through': 'resource', 'task.release.go-on': 'resource', 'task.release.passkey-challenge': 'resource', 'task.release.push-phone': 'resource', 'decision.answer': 'resource',
  'task.act.hold': 'resource', 'task.act.unhold': 'resource', 'task.act.requeue': 'resource',
  'task.act.cancel': 'resource', 'task.act.scope': 'resource', 'task.act.approve': 'resource',
  'task.act.plan': 'resource', 'task.act.plan-edit': 'resource', 'task.act.next': 'resource',
  'task.act.reopen': 'resource', 'task.act.steer': 'resource', 'task.act.reply': 'resource', 'task.act.accept-proof': 'resource',
  'task.act.accept-revision': 'resource', 'task.act.reject-revision': 'resource', 'task.act.route': 'resource',
  'task.act.retry-review': 'resource', 'task.act.complete': 'resource', 'task.act.merge': 'resource', 'task.act.land': 'resource', 'task.land-again': 'resource',
  'task.act.recheck-stopped': 'resource', 'task.act.stop': 'resource', 'task.act.stop-carrying': 'resource', 'task.act.pause': 'resource',
  'task.act.resume-arm': 'resource', 'task.act.resume': 'resource', 'chat.proposal.confirm': 'proposal', 'chat.proposal.dismiss': 'proposal',
  'recipes.prepare-send': 'collection', 'recipes.preview-send': 'collection', 'recipes.import-send': 'collection',
  'recipes.save-send': 'collection', 'recipes.launch-send': 'collection', 'run.act.add-tests': 'resource', 'run.act.checks': 'resource', 'run.act.comment': 'resource',
  'run.act.draft-repair': 'resource', 'run.act.note': 'resource', 'run.act.reveal': 'resource', 'run.act.revise': 'resource', 'session.forget-password': 'self', 'settings.advanced': 'self', 'settings.appearance-send': 'self',
} satisfies Record<string, Exclude<RouteDeclaration['limited'], 'deny'>>;

describe("the route table", () => {
  test('project-limited access matches the independent per-route decisions exactly', () => {
    expect(Object.fromEntries(ROUTES.filter(row => row.limited !== 'deny').map(row => [row.id, row.limited])))
      .toEqual(LIMITED_ACCESS);
    for (const id of ["settings.whats-new", "engine.whats-new"]) {
      expect(ROUTES.find(row => row.id === id), id).toMatchObject({ project: "none", needsProject: false });
    }
  });

  test("is well formed: unique ids and rows, each row wins its own sample", () => {
    expect(() => assertRouteTable()).not.toThrow();
    expect(() => assertRouteTable([...ROUTES, { ...ROUTES[0]!, id: "copy" }])).toThrow(/duplicate route/);
    expect(() => assertRouteTable([...ROUTES, { ...ROUTES[1]!, pattern: "^\\/never$", sample: "/never" }])).toThrow(/duplicate id/);
    const shadow = ROUTES.findIndex(route => route.id === "recipes.run");
    const reordered = [...ROUTES];
    reordered.splice(shadow, 0, { ...ROUTES.find(route => route.id === "recipes.other")!, id: "early-catch-all" });
    expect(() => assertRouteTable(reordered)).toThrow(/shadowed/);
  });

  test("every row's sample resolves to that row (intentional precedence)", () => {
    for (const route of ROUTES) expect(matchRoute(methodOf(route), route.sample, route.stage)?.id, route.sample).toBe(route.id);
  });

  test("every policy class keeps its invariant", () => {
    // Password step-up is a browser's POST, never a token's.
    for (const route of ROUTES.filter(one => one.scope === "step-up")) expect([route.method, route.callers], route.id).toEqual(["POST", ["cookie"]]);
    // The console admits cookies and bearers only, after Host validation and its own sign-in; reads need read, actions act or step-up.
    for (const route of consoleRoutes) {
      expect({ proof: route.proof, host: route.host }, route.id).toEqual({ proof: "console", host: "after" });
      expect(route.callers.every(caller => caller === "cookie" || caller === "bearer"), route.id).toBe(true);
      expect(route.scope, route.id).toEqual(isWriteMethod(route.method) ? expect.stringMatching(/^(act|step-up)$/) : "read");
    }
    // Only health and the signed hooks answer before Host validation.
    expect(ids(ROUTES.filter(one => one.host === "before"))).toEqual(["edge.healthz", ...ids(edgeRoutes.filter(one => one.sample.startsWith("/hooks/")))]);
    for (const route of ROUTES.filter(one => one.host === "before" && one.id !== "edge.healthz")) expect(route.proof, route.id).toBe("adapter");
    // An edge row either is public (anonymous, needs nothing, names no project) or keeps its protocol's own proof.
    for (const route of edgeRoutes.filter(one => one.proof === "public")) {
      expect({ scope: route.scope, project: route.project }, route.id).toEqual({ scope: "none", project: "none" });
      expect(route.callers.every(caller => caller === "anonymous" || caller === "cookie"), route.id).toBe(true);
    }
    for (const route of edgeRoutes.filter(one => one.callers.some(caller => !["anonymous", "cookie"].includes(caller)) || one.scope !== "none")) expect(route.proof, route.id).toBe("adapter");
    // A verified external sender is the row's only caller and proves itself in its adapter.
    for (const route of ROUTES.filter(one => one.callers.includes("service"))) expect({ callers: route.callers, proof: route.proof, scope: route.scope }, route.id).toEqual({ callers: ["service"], proof: "adapter", scope: "none" });
    // Project-limited access, the opener redirect and the viewer exception are console facts; the viewer may only POST.
    for (const route of ROUTES.filter(one => one.limited !== "deny")) expect(route.stage, route.id).toBe("console");
    for (const route of ROUTES.filter(one => one.needsProject)) expect([route.stage, route.method], route.id).toEqual(["console", "GET"]);
    for (const route of ROUTES.filter(one => one.viewer)) expect([route.method, route.callers.includes("cookie")], route.id).toEqual(["POST", true]);
    expect(ids(consoleRoutes.filter(one => one.viewer))).toEqual(["engine.roadmap.filter-preview", "session.forget-password", "settings.appearance-send", "settings.advanced", "settings.passkeys-options", "settings.passkeys-remove", "settings.passkeys-add", "settings.passkeys-rename", "projects.select", "engine.chat.thread-read", "session.editor-links", "agents.seen", "agents.watch"]);
    // Each limited kind names how its object is found.
    for (const route of ROUTES.filter(one => one.limited === "self")) expect(["coding", "session"], route.id).toContain(route.project);
    expect(ids(ROUTES.filter(one => one.limited === "proposal"))).toEqual(ids(ROUTES.filter(one => one.project === "proposal")));
    expect(ids(ROUTES.filter(one => one.limited === "conversation"))).toEqual(["engine.chat", "chat.page", "chat.legacy-cost"]);
    for (const route of ROUTES.filter(one => ["task", "run", "decision", "routine", "flow"].includes(one.project))) expect(["resource", "deny"], route.id).toContain(route.limited);
    // Every project resolver but the adapter's is a console fact.
    for (const route of edgeRoutes) expect(["none", "flow", "adapter"], route.id).toContain(route.project);
    // Own refusal wording belongs to cookie-only console rows.
    for (const route of ROUTES.filter(one => one.scopeRefusal !== undefined || one.callerRefusal !== undefined)) expect([route.stage, route.callers], route.id).toEqual(["console", ["cookie"]]);
  });

  test("one live stream: GET /live, readable by a browser or a token, each room proving its own access", () => {
    const live = matchRoute("GET", "/live", "edge");
    expect(live).toMatchObject({ id: "live", callers: ["cookie", "bearer"], scope: "read", project: "adapter", proof: "adapter", needsProject: false });
    for (const old of ["/t/one/live", "/flows/7/live", "/chat/stream"]) expect(matchRoute("GET", old, "console"), old).toBeNull();
    expect(matchRoute("GET", "/api/team/events")).toBeNull();
    expect(matchRoute("POST", "/live", "console")).toBeNull();
    // Fluid pages 1b: a page's probe of its own stream. A browser session only, a read, and the local owner's like /live.
    const ping = matchRoute("GET", "/live/ping", "edge");
    expect(ping).toMatchObject({ id: "live.ping", domain: "live", callers: ["cookie"], scope: "read", project: "adapter", proof: "adapter", needsProject: false, local: "allow", localAct: "read" });
    for (const method of ["POST", "GET,HEAD"]) expect(ROUTES.filter(one => one.method === method && new RegExp(one.pattern).test("/live/ping")), method).toEqual([]);
    expect(matchRoute("GET", "/live/ping/x")).toBeNull();
  });

  test("undeclared paths and wrong methods match nothing", () => {
    for (const path of ["/nope", "/settings/nope", "/t", "/t/a/b/c", "/r/x", "/flows/0/export", "/flows/1/export/x", "/chat/action/x", "/admin", "/.env", "/login/../board"]) {
      expect(matchRoute("GET", path, "console"), path).toBeNull();
      expect(matchRoute("POST", path, "console"), path).toBeNull();
    }
    expect(matchRoute("POST", "/board", "console")).toBeNull();
    expect(matchRoute("GET", "/tasks/add", "console")).toBeNull();
    expect(matchRoute("DELETE", "/board", "console")).toBeNull();
    expect(matchRoute("HEAD", "/board", "console")).toBeNull();
  });
});

describe("retired pages (docs/plans/plain-toolroll.md P1.4)", () => {
  const retired = ROUTES.filter(route => route.retired === true);
  test("every retired GET is a redirect row with a target and no page of its own; Work and results keep theirs", () => {
    expect(ids(retired).sort()).toEqual(["board", "chat.legacy-cost", "done", "inbox", "next", "queue", "settings.group-advanced", "start-builder", "tasks", "work", "work.put-away", "workbench"]);
    for (const route of retired) {
      expect(route.method, route.id).toBe("GET");
      expect(RETIRED_ROUTES[route.id], route.id).toBeDefined();
      // Admitted exactly as the page it leads to: never sent to the project opener first, a listing for a limited person
      // (a retired Settings page: unscoped, as its area page is).
      expect(route.needsProject, route.id).toBe(false);
      expect(route.limited, route.id).toBe(route.id === "chat.legacy-cost" ? "conversation" : SETTINGS_RETIRED[route.id] !== undefined ? "unscoped" : "collection");
    }
    for (const id of ["home", "review", "tasks.archive", "task.page"]) expect(ROUTES.find(route => route.id === id)?.retired, id).toBeUndefined();
  });

  test("the archive POST row is unchanged: its path, step-up and approver rule", () => {
    const apply = ROUTES.find(route => route.id === "work.put-away.apply")!;
    expect(apply).toMatchObject({ method: "POST", pattern: "^\\/work\\/put-away$", scope: "step-up", callers: ["cookie"], limited: "collection", role: "approver", roleBrowser: true });
    expect(matchRoute("POST", "/work/put-away")?.id).toBe("work.put-away.apply");
    expect(matchRoute("GET", "/tasks/archive")?.id).toBe("tasks.archive");
  });

  test("each redirect keeps only the keys its target knows", () => {
    const at = (id: string, path: string) => RETIRED_ROUTES[id]!(new URL(path, "http://x"));
    expect(at("work", "/work")).toBe("/");
    expect(at("work", "/work?view=needs-you&project=%2Fr%2Fshop&evil=1")).toBe("/?project=%2Fr%2Fshop&view=needs-you");
    expect(at("work", "/work?layout=board&state=failed")).toBe("/?view=board");
    expect(at("work", "/work?all=1&view=running")).toBe("/?view=running");
    expect(at("work", "/work?project=a&project=b")).toBe("/");
    expect(at("inbox", "/inbox?tab=ready")).toBe("/");
    expect(at("next", "/next?skip=d:1")).toBe("/");
    expect(at("workbench", "/workbench?t=one")).toBe("/");
    expect(at("board", "/board")).toBe("/?view=board");
    expect(at("board", "/board?view=order")).toBe("/?view=order");
    expect(at("board", "/board?scope=all")).toBe("/?view=board");
    expect(at("queue", "/queue")).toBe("/?view=order");
    expect(at("done", "/done")).toBe("/?view=done");
    expect(at("review", "/review")).toBe("/?view=ready");
    expect(at("work.put-away", "/work/put-away?days=30")).toBe("/tasks/archive?days=30");
    // Tasks (S2a): Work with the same query; a template link still opens the new-task page with it.
    expect(at("tasks", "/tasks")).toBe("/");
    expect(at("tasks", "/tasks?view=needs-you&project=%2Fr%2Fshop")).toBe("/?view=needs-you&project=%2Fr%2Fshop");
    expect(at("tasks", "/tasks?template=bugfix")).toBe("/tasks/new?template=bugfix");
    expect(at("work.put-away", "/work/put-away?days=../x")).toBe("/tasks/archive");
  });

  test("one task view (one-workspace plan S1): the old result addresses and the full record lead to the task page, exactly as named", () => {
    // Not retired rows: each keeps its handler (its refusals, a running build's record, the JSON and print), and leads
    // only what it would have shown to the place it named.
    for (const id of ["review", "run.page", "task.evidence"]) {
      expect(ROUTES.find(route => route.id === id)?.retired, id).toBeUndefined();
      expect(TASK_VIEW_REDIRECTS[id as keyof typeof TASK_VIEW_REDIRECTS], id).toBeDefined();
    }
    const at = (path: string) => new URL(path, "http://x");
    expect(TASK_VIEW_REDIRECTS.review(at("/review?result=T&run=4&tab=changes"))).toBe("/t/T?tab=result&run=4&section=changes");
    expect(TASK_VIEW_REDIRECTS.review(at("/review?result=T"))).toBe("/t/T?tab=result");
    expect(TASK_VIEW_REDIRECTS.review(at("/review?result=T&run=4&noted=1"))).toBe("/t/T?tab=result&run=4&noted=1");
    expect(TASK_VIEW_REDIRECTS.review(at("/review?result=T&refused=reason&evil=1"))).toBe("/t/T?tab=result&refused=reason");
    expect(TASK_VIEW_REDIRECTS.review(at("/review"))).toBeNull();
    expect(TASK_VIEW_REDIRECTS["run.page"](at("/r/7"), "T", 7)).toBe("/t/T?tab=result&run=7");
    expect(TASK_VIEW_REDIRECTS["run.page"](at("/r/7?tab=checks"), "T", 7)).toBe("/t/T?tab=result&run=7&section=checks");
    expect(TASK_VIEW_REDIRECTS["run.page"](at("/r/7?record=1"), "T", 7)).toBeNull();
    expect(TASK_VIEW_REDIRECTS["run.page"](at("/r/7?fragment=facts"), "T", 7)).toBeNull();
    expect(TASK_VIEW_REDIRECTS["task.evidence"](at("/t/T/evidence"), "T")).toBe("/t/T?tab=record#record");
    expect(TASK_VIEW_REDIRECTS["task.evidence"](at("/t/T/evidence?format=json"), "T")).toBeNull();
    expect(TASK_VIEW_REDIRECTS["task.evidence"](at("/t/T/evidence?print=1"), "T")).toBeNull();
  });

  test("/n/<number> is its own row outside /t/, numbers only", () => {
    expect(matchRoute("GET", "/n/41")?.id).toBe("n.task");
    for (const path of ["/n/0", "/n/1x", "/n/../x", "/n/fix-the-footer", "/n/41/x"]) expect(matchRoute("GET", path)?.id, path).not.toBe("n.task");
  });
});
