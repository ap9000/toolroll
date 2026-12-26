/**
 * Settings → Advanced off hides entry points only (the eight plan, W4 v2/v3). The safety rule: whatever the switch, a
 * person still sees what waits on them, every active safety setting's state and its off switch (Passwordless on,
 * provider sign-in set up, an active operating mode, local mode, API tokens and browser sessions),
 * and Settings → Advanced lists every advanced page. Each row here is one of those.
 */
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test } from "vitest";
import { ADVANCED_PAGES } from "./advanced-view.js";
import { browserNavigationOf } from "./browser-workspace.js";
import { FormToken } from "./browser/ui/index.js";
import { SettingsView } from "./browser/views/settings-view.js";
import { SettingsHomeView } from "./browser/views/settings-home-view.js";
import { ApprovalPageView, ModelsPageView, SettingsAreaPageView } from "./browser/views/settings-pages-view.js";
import type { ProviderKeyRow } from "./browser/views/settings-types.js";
import type { ApprovalRulesView, ModelsView, SettingsFacts } from "./settings-data.js";
import { requestContext } from "./server/request-context.js";
import { settingsRows, workToolRows } from "./server/screen.js";
import { generalSections, renderAreaData, type SectionPerson } from "./server/settings-sections.js";

const renderElement = (el: React.ReactElement): string =>
  renderToStaticMarkup(createElement(FormToken.Provider, { value: "c" }, el));

const facts = (over: Partial<SettingsFacts> = {}, on = false): SettingsFacts => ({
  name: "alex", approver: true, operator: true, browser: true, installation: true, said: null, problem: null, theme: "system", accent: "#000000",
  version: null, permission: null, quality: null, providers: null, workers: [], updates: null, firstResult: null, chat: null, messaging: null,
  push: null, digest: null, telegram: { state: "", current: "", delivery: null, failing: false }, email: null, phone: null, projects: [],
  people: null, passwordless: false, sso: null, access: { sessions: 2, tokens: 1 }, backup: null, local: null,
  advanced: { on, canChange: true }, ...over,
});

const EMPTY_RULES = { protectedPaths: [], notRequester: false, protectProject: false } as unknown as ApprovalRulesView["rules"];
const RULES: ApprovalRulesView = { ok: true, rules: EMPTY_RULES, available: [] } as unknown as ApprovalRulesView;

const MODELS_VIEW: ModelsView = {
  runtimes: [],
  watch: { state: "off", label: "Off" } as unknown as ModelsView["watch"],
  steps: (["plan", "build", "repair", "review"] as const).map(key => ({
    key, own: null, effective: null, follows: key === "repair" ? "build" : null, installation: null, slots: [], sizes: [],
  })),
  marks: {}, savedEfforts: {}, singleProviders: [],
  chat: null,
  fresh: [],
  csrf: "c",
  canManage: false,
  said: null,
  problem: null,
  scope: { value: "installation", label: "Installation", options: [{ value: "installation", label: "Installation" }], digest: "d" },
  newer: [],
  preview: null,
  unresolved: null,
  sizing: { small: "", routine: "", large: "", risky: "", classifier: "" },
  routing: "",
  recent: [],
  waiting: [],
};

describe("with Advanced off, never hidden", () => {
  test.each([
    ["enabled Passwordless", facts({ passwordless: true }), "/settings/passwordless"],
    ["provider sign-in that is set up", facts({ sso: "Okta" }), "/settings/sign-in"],
    ["live browser sessions and active API tokens", facts(), "/settings/sessions"],
    // Local mode lives on General now (settings plan F0); People and sign-in keeps its old #local-mode, leading there.
    ["enabled local mode, leading to its home", facts({ local: { owner: false, passwordSet: true, canTurnOff: true } }), 'href="/settings/general?section=local-mode"'],
    ["who can get in", facts(), 'href="/people"'],
  ])("%s", (_name, view, needle) => {
    expect(renderElement(createElement(SettingsHomeView, { group: "access", facts: view }))).toContain(needle);
  });
  test("an active operating mode keeps its link (its terms and End it); Requirements always stays", () => {
    const page = (modeActive: boolean) => renderElement(createElement(ApprovalPageView, {
      facts: { said: null, problem: null, permission: null, quality: null },
      projects: [],
      chosen: "",
      rules: RULES,
      release: null,
      mode: "shop: night shift",
      advanced: { on: false, modeActive },
      said: null,
      problem: null,
    }));
    expect(page(true)).toContain('href="/mode"');
    expect(page(true)).toContain('href="/caps"');
    expect(page(false)).not.toContain('href="/mode"');
    expect(page(false)).not.toContain("/settings/policy");
    expect(page(false)).toContain('href="/caps"');
  });
  test("Policy keeps its link and what it is now while any restriction applies (or can't be read)", () => {
    const page = (policy: string | null) => renderElement(createElement(ApprovalPageView, {
      facts: { said: null, problem: null, permission: null, quality: null },
      projects: [],
      chosen: "",
      rules: RULES,
      release: null,
      mode: "",
      advanced: { on: false, modeActive: false, policy },
      said: null,
      problem: null,
    }));
    const restricted = page("Providers: Claude · models: any · tools: any · ceiling: Standard");
    expect(restricted).toContain('href="/settings/policy"');
    expect(restricted).toContain("ceiling: Standard");
    expect(page(null)).not.toContain("/settings/policy");
  });
  test("what waits on this person in Settings", () => {
    const hub = renderElement(createElement(SettingsHomeView, { group: "hub", facts: facts({ workers: [], backup: { failed: true, words: "Failed today" } }) }));
    expect(hub).toContain("Nothing is taking work");
    expect(hub).toContain("The last backup failed");
  });
  test("ModelsPageView gates provider status by advancedOn", () => {
    const providers: ProviderKeyRow[] = [{ provider: "claude", name: "Claude", mode: "api-key", subscriptionCapable: true, statusWords: "Ready", statusTone: "ok", detail: "Key saved", keyStored: true, envName: "ANTHROPIC_API_KEY" }];
    const off = renderElement(createElement(ModelsPageView, {
      view: MODELS_VIEW, projects: [], repo: "/r", providerKeys: providers, openrouter: null, advancedOn: false, said: null, problem: null,
    }));
    const on = renderElement(createElement(ModelsPageView, {
      view: MODELS_VIEW, projects: [], repo: "/r", providerKeys: providers, openrouter: null, advancedOn: true, said: null, problem: null,
    }));
    expect(off).not.toContain("/settings/models/agent");
    expect(on).not.toContain("/settings/models/agent");
    expect(off).not.toContain('id="models-providers"');
    expect(on).toContain('id="models-providers"');
  });
  test("Home keeps the count and Agents stays visible with Advanced off", () => {
    const off = browserNavigationOf("/flows", 3);
    expect(off.map(one => one.label)).toEqual(["Home", "Library", "Chat", "Agents", "Settings"]);
    expect(off[0]).toMatchObject({ count: 3 });
    expect(off.find(one => one.label === "Agents")?.active).toBe(true);
    expect(browserNavigationOf("/agents", 0).find(one => one.label === "Agents")?.active).toBe(true);
    // Computers stays with Advanced off (connecting a builder is part of the main loop; settings plan F2).
    expect(settingsRows(false, true, false).map(one => one.key)).toEqual(["settings", "fleet", "caps", "people", "system"]);
    expect(workToolRows(false, false, true, false).map(one => one.key)).not.toContain("spend");
  });
});

/** General as an operator (or another person) sees it, with the switch as given; `open` asks for the Advanced detail. */
const OPERATOR: SectionPerson = { name: "alex", via: "cookie", role: "approver", authority: "full", operator: true, restricted: false, installation: true, passwordSet: true,
  principal: { caller: "cookie", capability: "act", viewer: false, token: false }, unscopedConsole: false, demo: false };
const general = (advanced: boolean, options: { person?: SectionPerson; open?: boolean; localMode?: boolean } = {}) =>
  requestContext.run({ csrf: "c", returnTo: "/", advanced }, () => {
    const data = renderAreaData("general",
      generalSections({ passwordless: () => false, localModeOn: () => options.localMode === true,
        installMode: () => ({ mode: "solo", facts: [], declared: null }), taskSizing: () => ({ on: false, chosen: false, sizer: null, available: "claude", byEnv: false }), flexible: () => ({ on: false }),
        flexibleSignIn: () => ({ state: "none" }), passwordFree: () => false }),
      { person: options.person ?? OPERATOR, project: null, now: new Date(), prefs: { theme: "system", accent: "#000000", advanced } },
      { section: options.open === true ? "advanced" : null, open: options.open === true });
    return renderElement(createElement(SettingsAreaPageView, {
      view: {
        kind: "settings-area",
        group: "general",
        title: "General",
        said: null,
        problem: null,
        jump: [],
        askedSection: options.open === true ? "advanced" : null,
        sections: data.sections,
      },
    }));
  });

describe("Settings → General → Show advanced features (Settings → Advanced, retired)", () => {
  test("the switch always; every advanced page whatever the switch, on request; operator-only pages only to an operator", () => {
    for (const on of [false, true]) {
      const page = general(on, { open: true });
      for (const one of ADVANCED_PAGES) expect(page).toContain(`href="${one.href}"`);
      expect(page).toContain('action="/settings/advanced"');
      expect(page).toContain(`name="advanced" value="${on ? "off" : "on"}"`);
      // Not asked: the summary offers the list instead of carrying it.
      expect(general(on)).toContain('href="/settings/general?section=advanced&amp;open=1#advanced"');
      expect(general(on)).not.toContain('href="/flows"');
    }
    const viewer = /<section class="k-ssec" id="advanced"[\s\S]*?<\/section>/.exec(general(false, { open: true, person: { ...OPERATOR, name: "vic", role: "viewer", operator: false } }))![0];
    for (const one of ADVANCED_PAGES) expect(viewer.includes(`href="${one.href}"`)).toBe(one.operator !== true);
  });
  test("enabled local mode keeps its off switch with Advanced off: General leads to its change document", () => {
    expect(general(false, { localMode: true })).toContain('href="/settings/change/local-mode"');
    expect(general(false, { localMode: false })).not.toContain("/settings/change/local-mode");
  });
  test("the overview says where the switch is; Spend leaves the menu while off", () => {
    const off = renderElement(createElement(SettingsHomeView, { group: "agents", facts: facts() }));
    expect(off).not.toContain('href="/settings/advanced"');
    const hub = renderElement(createElement(SettingsHomeView, { group: "hub", facts: facts() }));
    expect(hub).toContain("advanced features off");
    expect(hub).not.toContain('href="/spend"');
    expect(off).not.toContain('href="/spend"');
  });

  test.each([
    [true, true, 2, 2],
    [false, true, 0, 2],
    [false, false, 0, 0],
  ] as const)("both Settings menus respect operator=%s and approver=%s", (operator, approver, spend, system) => {
    const data = facts({ operator, approver, version: "9.8.7" }, true);
    const hub = renderElement(createElement(SettingsHomeView, { group: "hub", facts: data }));
    expect(hub.split('href="/spend"').length - 1).toBe(spend);
    expect(hub.split('href="/settings/system"').length - 1).toBe(system);
    const subpage = renderElement(createElement(SettingsView, { view: {
      kind: "settings-area", group: "general", title: "General", said: null, problem: null, jump: [], askedSection: null, sections: [],
      nav: operator ? "all" : approver ? "system" : "basic",
    } }));
    expect(subpage.includes('href="/spend"')).toBe(spend > 0);
    expect(subpage.includes('href="/settings/system"')).toBe(system > 0);
    expect(hub).not.toContain("9.8.7");
    if (operator) expect(renderElement(createElement(SettingsHomeView, { group: "system", facts: data }))).toContain("9.8.7");
  });
});
