// @vitest-environment node
/** The server's render of the workspace (ssr.tsx, workspace-ssr.ts): what it may read beyond the request's own workspace,
 * and that nothing of one viewer's page reaches the next one's (the renderer lives as long as the console). */
import { afterEach, expect, test, vi } from "vitest";
import { NO_COUNTS } from "../agent-state-words.js";
import type { BrowserWorkspace } from "../browser-workspace.js";
import { drawWorkspace, localeOf, MAX_DRAWN_WORKSPACE, widthOf, zoneOf } from "../workspace-ssr.js";
import { reactMarkup } from "../html.js";
import { widthMatches } from "./render-env.js";

const env = { now: Date.parse("2026-11-29T12:00:00Z"), zone: "UTC", locale: "en-US", width: 390 };
const viewer = (user: string, secret: string, over: Partial<BrowserWorkspace> = {}): BrowserWorkspace => ({
  version: 1, path: "/settings/retention", title: "Retention", user, csrf: `csrf-${user}`, sensitive: false, refreshUrl: "/settings/retention",
  receipt: null, projects: [{ name: `${secret}-project`, path: `/r/${secret}`, href: `/?project=${secret}`, knowledgeHref: "/knowledge" }],
  crew: [], crewTruncated: false, conversation: null, focus: null, result: null, catchUp: null, controls: null, notices: [`${secret} notice`],
  navigation: [{ label: "Settings", href: "/settings", active: true }], openProject: `/r/${secret}`,
  projectStates: [{ path: `/r/${secret}`, name: `${secret}-project`, href: `/?project=${secret}`, state: "needs-you", counts: { ...NO_COUNTS, "needs-you": 2 }, tasks: [], more: 0, asks: [] }],
  presence: { me: user, accounts: [user, `${secret}-mate`], owners: {} },
  ...over,
});
const fresh = async () => { vi.resetModules(); return await import("./ssr.js"); };
afterEach(() => { vi.resetModules(); });

test("one viewer's page never reaches the next: the second render is exactly a fresh process's", async () => {
  const shared = await fresh();
  const alex = viewer("alex", "alexsecret"), sam = viewer("sam", "samsecret");
  const first = shared.renderWorkspace(alex, env);
  expect(first).toContain("alexsecret");
  const second = shared.renderWorkspace(sam, env);
  expect(second).not.toMatch(/alexsecret|csrf-alex/);
  expect(second).toBe((await fresh()).renderWorkspace(sam, env));
  // A password page too, after an ordinary one.
  const { projectStates: _states, ...locked } = viewer("sam", "samsecret", { sensitive: true });
  expect(shared.renderWorkspace(locked, env)).toBe((await fresh()).renderWorkspace(locked, env));
});

test("a workflow draft stays in its tab until this session can submit it", async () => {
  const shared = await fresh();
  // A restarted console can still draw the form, but submitting it would replace the draft with a refusal.
  const gallery = viewer("alex", "shop", {
    path: "/flows/new/blank", refreshUrl: "/flows/new/blank",
    view: {
      kind: "gallery-use", template: { id: "blank", name: "Blank flow", promise: "", asks: [] },
      name: "Checks", repo: "/r/shop", projects: [{ path: "/r/shop", name: "shop" }],
      tools: [], steps: [], needsWords: "", said: null, problem: null, canAct: true,
      preview: { digest: "current-digest", does: [], never: "", steps: [], startsFrom: [], anyone: false },
      sendResult: { show: true, key: "send-result", title: "Send me the result", checked: true },
    },
  });
  const href = "/login/rekey?return=%2Fflows%2Fnew%2Fblank";
  const stale = shared.renderWorkspace({ ...gallery, reconnect: { kind: "password", href } }, env);
  expect(stale).toContain('value="Checks"');
  expect(stale).not.toContain('value="create"');
  expect(stale).not.toContain('value="preview"');
  const links = stale.match(/<a\b[^>]*href="\/login\/rekey[^"]*"[^>]*>/g);
  expect(links).toHaveLength(1);
  expect(links?.[0]).toContain(`href="${href}"`);
  expect(links?.[0]).toContain('target="_blank"');
  expect(links?.[0]).toContain('rel="noopener"');
  const local = shared.renderWorkspace({ ...gallery, reconnect: { kind: "command", command: "toolroll --web" } }, env);
  expect(local).toContain("toolroll --web");
  expect(local).not.toContain('value="create"');
  expect(local).not.toContain("/login/rekey");
  const active = shared.renderWorkspace(gallery, env);
  expect(active).toContain('value="create"');
  expect(active).not.toContain("/login/rekey");
});

test("the Needs-you count is each page's own: a page without one never shows the last one drawn", async () => {
  const shared = await fresh();
  const work = (count: number) => [{ label: "Work", href: "/", active: false, count, countLabel: `${count} need you here` }, { label: "Settings", href: "/settings", active: true }];
  const a = viewer("alex", "a", { needsYou: { count: 3, saturated: false, scope: null, label: "3 need you", href: "/?view=needs-you" } });
  const b = viewer("sam", "b", { navigation: work(7) }), c = viewer("robin", "c", { navigation: work(2) });
  shared.renderWorkspace(a, env);
  expect(shared.renderWorkspace(b, env)).toContain("7 need you here");
  const third = shared.renderWorkspace(c, env);
  expect(third).not.toContain("7 need you here");
  expect(third).toBe((await fresh()).renderWorkspace(c, env));
});

test("a render reads only its workspace and env: the clock, zone and width are pinned, and let go after", async () => {
  const ssr = await fresh();
  const page = viewer("alex", "x");
  const at = ssr.renderWorkspace(page, env);
  vi.useFakeTimers({ now: env.now + 86_400_000 * 40 });
  try { expect(ssr.renderWorkspace(page, env)).toBe(at); } finally { vi.useRealTimers(); }
  // Nested pins are refused: one render at a time.
  const { withRenderEnv, renderNowMs } = await import("./render-env.js");
  expect(() => withRenderEnv(env, () => withRenderEnv(env, () => 0))).toThrow();
  expect(withRenderEnv(env, renderNowMs)).toBe(env.now);
  expect(Math.abs(renderNowMs() - Date.now())).toBeLessThan(1000);
});

test("a page too big to draw at once on the request's thread goes without a server render, and the browser draws it", () => {
  const viewerEnv = { zone: "UTC", locale: "en-US", width: 390 };
  expect(drawWorkspace(viewer("alex", "x"), viewerEnv)).not.toBeNull();
  const huge = viewer("alex", "x", { notices: ["x".repeat(MAX_DRAWN_WORKSPACE)] });
  expect(drawWorkspace(huge, viewerEnv)).toBeNull();
});

test("the server's markup never carries a script: the document's scripts are the shell's own, nonce'd", () => {
  expect(() => reactMarkup('<div><script>alert(1)</script></div>')).toThrow();
  expect(() => reactMarkup('<div><SCRIPT src="/x.js"></SCRIPT></div>')).toThrow();
  expect(reactMarkup("<p>&lt;script&gt; is text</p>")).toBeDefined();
});

test.each([
  ["so-tz=Europe%2FLondon", "Europe/London"], ["so-tz=America/New_York; other=1", "America/New_York"], [undefined, "UTC"],
  ["so-tz=Not%2FA_Zone", "UTC"], ["so-tz=%E0%A4%A", "UTC"], ["so-tz=..%2F..%2Fetc", "UTC"], ["so-tz=Europe/London<script>", "UTC"],
])("the zone cookie %s reads as %s", (cookie, zone) => { expect(zoneOf(cookie)).toBe(zone); });

test.each([
  ["en-GB,en;q=0.9", "en-GB"], ["fr", "fr"], [undefined, "en-US"], ["*", "en-US"], ["x\"><script>", "en-US"], ["en-US;q=0.8", "en-US"],
])("Accept-Language %s draws clock words as %s", (header, locale) => { expect(localeOf(header)).toBe(locale); });

test.each([
  ["so-vw=390", undefined, 390], ["a=1; so-vw=1440", undefined, 1440], ["so-vw=99", "Mozilla/5.0 (iPhone)", 390], ["so-vw=99999", undefined, 1280],
  [undefined, "Mozilla/5.0 (Linux; Android 14) Mobile", 390], [undefined, "Mozilla/5.0 (Macintosh)", 1280],
])("width from cookie %s and agent %s is %s", (cookie, agent, width) => { expect(widthOf(cookie, agent)).toBe(width); });

test.each([
  ["(max-width: 760px)", 390, true], ["(max-width: 760px)", 761, false], ["(min-width: 1100px)", 1100, true],
  ["(min-width: 761px) and (max-width: 1149px)", 900, true], ["(pointer: fine)", 1440, false], ["(prefers-reduced-motion: reduce)", 390, false],
])("a pinned %s at %i px matches: %s", (query, width, matches) => { expect(widthMatches(query, width)).toBe(matches); });
