/**
 * The settings section foundation (the eight settings plan v2 §2, slice F0): every section keeps its page's pinned
 * route policy; admission (read), data scope and action capability are decided before any loader runs, with zero
 * loader calls for a denied persona and the reads a viewer has today kept; one canonical project; the check a
 * session-bound act makes against the project its form was rendered for; change documents; retired addresses; the
 * script and proof inventories.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test, vi } from "vitest";
import { htmlString } from "../html.js";
import { PROOF_INVENTORY } from "../settings-proofs.js";
import { loginReturn } from "./http.js";
import * as oneTimeSecret from "./one-time-secret.js";
import { requestContext } from "./request-context.js";
import { RETIRED_ROUTES, SETTINGS_RETIRED, settingsRetiredHref } from "./retired-routes.js";
import { holdsRole } from "./route-policy.js";
import { ROUTES } from "./route-table.js";
import { SCRIPT_INVENTORY } from "./settings-scripts.js";
import { CHANGE_DOCUMENTS, SETTINGS_SECTIONS, type SectionDeclaration, type SectionPolicy } from "./settings-section-table.js";
import { computersSections } from "./settings-computers.js";
import {
  PROJECT_NOT_AVAILABLE, admitSection, askedSection, changeDocumentData, generalSections, renderAreaData, resolveSettingsProject, sessionProjectCheck,
  type GeneralDeps, type SectionImpl, type SectionImpls, type SectionPerson,
} from "./settings-sections.js";

const render = <T>(run: () => T): T => requestContext.run({ csrf: "c-1", returnTo: "/settings/general" }, run);
const serialized = (data: unknown): string => JSON.stringify(data);

const PINNED: Record<string, SectionPolicy> = {
  "settings.group-general": { callers: ["cookie", "bearer"], scope: "read", project: "session", limited: "unscoped", needsProject: false, role: "any", roleBrowser: false, viewer: false, local: "allow" },
  "settings.group-advanced": { callers: ["cookie", "bearer"], scope: "read", project: "session", limited: "unscoped", needsProject: false, role: "any", roleBrowser: false, viewer: false, local: "allow" },
  "settings.group-access": { callers: ["cookie", "bearer"], scope: "read", project: "session", limited: "unscoped", needsProject: false, role: "any", roleBrowser: false, viewer: false, local: "allow" },
  "start-builder": { callers: ["cookie", "bearer"], scope: "read", project: "session", limited: "unscoped", needsProject: false, role: "any", roleBrowser: false, viewer: false, local: "allow" },
  "fleet": { callers: ["cookie", "bearer"], scope: "read", project: "session", limited: "deny", needsProject: false, role: "any", roleBrowser: false, viewer: false, local: "allow" },
};
const policyOf = (row: (typeof ROUTES)[number]): SectionPolicy => ({ callers: row.callers, scope: row.scope, project: row.project, limited: row.limited, needsProject: row.needsProject,
  role: row.role, roleBrowser: row.roleBrowser, ...(row.roleRefusal === undefined ? {} : { roleRefusal: row.roleRefusal }), viewer: row.viewer, local: row.local });

describe("every section keeps the route policy of the page it came from", () => {
  test.each(SETTINGS_SECTIONS.map(one => [one.id, one] as const))("%s", (_id, section) => {
    expect(PINNED[section.pinnedFrom], section.pinnedFrom).toBeDefined();
    expect(section.policy).toEqual(PINNED[section.pinnedFrom]);
    expect(policyOf(ROUTES.find(row => row.id === section.pinnedFrom)!)).toEqual(PINNED[section.pinnedFrom]);
  });
  test("each change document is one GET row carrying its section's policy, and nothing else is one", () => {
    const rows = ROUTES.filter(row => row.id.startsWith("settings.change."));
    expect(rows.map(row => row.id).sort()).toEqual(CHANGE_DOCUMENTS.map(one => `settings.change.${one.id}`).sort());
    for (const one of CHANGE_DOCUMENTS) {
      const row = rows.find(each => each.id === `settings.change.${one.id}`)!;
      expect([row.stage, row.method, row.sample, row.retired]).toEqual(["console", "GET", `/settings/change/${one.id}`, undefined]);
      expect(policyOf(row)).toEqual(one.section.policy);
      expect(PROOF_INVENTORY.find(proof => proof.id === one.proof)?.routes.length).toBeGreaterThan(0);
      expect(Object.keys(one.section.act)).toContain(one.act);
    }
  });
  test("ids are unique, and every section of the table has an implementation", () => {
    expect(new Set(SETTINGS_SECTIONS.map(one => one.id)).size).toBe(SETTINGS_SECTIONS.length);
    expect(new Set(CHANGE_DOCUMENTS.map(one => one.id)).size).toBe(CHANGE_DOCUMENTS.length);
    const general = generalSections(DEPS);
    expect(Object.keys(general).sort()).toEqual(SETTINGS_SECTIONS.filter(one => one.area === "general").map(one => one.id).sort());
    const computers = computersSections({} as never, { task: null, computer: null, drafts: {} });
    expect(Object.keys(computers).sort()).toEqual(SETTINGS_SECTIONS.filter(one => one.area === "computers").map(one => one.id).sort());
    expect([...new Set(SETTINGS_SECTIONS.map(one => one.area))].sort()).toEqual(["computers", "general"]);
  });
});

test("holdsRole is the console's role rule exactly (dispatchConsole calls it; so does every section)", () => {
  const before = (route: { role: string; roleBrowser: boolean }, who: { via: string; role: string }, operator: boolean) =>
    route.role === "any" || ((!route.roleBrowser || who.via === "cookie") && (route.role === "approver" ? who.role === "approver" : operator));
  let cases = 0;
  for (const role of ["any", "approver", "operator"] as const) for (const roleBrowser of [false, true]) for (const via of ["cookie", "bearer"] as const)
    for (const who of ["approver", "viewer"] as const) for (const operator of [false, true]) {
      expect(holdsRole({ role, roleBrowser }, { name: "n", via, role: who }, () => operator), `${role} ${roleBrowser} ${via} ${who} ${operator}`).toBe(before({ role, roleBrowser }, { via, role: who }, operator));
      cases++;
    }
  expect(cases).toBe(48);
  expect(readFileSync(new URL("../serve.ts", import.meta.url), "utf8")).toContain("if (!holdsRole(route, who, name => store.isInstanceOperator(name))) {");
});

const OPERATOR: SectionPerson = { name: "alex", via: "cookie", role: "approver", authority: "full", operator: true, restricted: false, installation: true, passwordSet: true,
  principal: { caller: "cookie", capability: "act", viewer: false, token: false }, unscopedConsole: false, demo: false };
const PERSONAS: Record<string, SectionPerson> = {
  operator: OPERATOR,
  "installation approver": { ...OPERATOR, name: "ines", operator: false },
  "project-limited approver": { ...OPERATOR, name: "lim", operator: false, restricted: true, installation: false },
  viewer: { ...OPERATOR, name: "vera", role: "viewer", operator: false, principal: { caller: "cookie", capability: "read", viewer: true, token: false } },
  "API token": { ...OPERATOR, via: "bearer", principal: { caller: "bearer", capability: "act", viewer: false, token: true } },
  "read-only token": { ...OPERATOR, via: "bearer", principal: { caller: "bearer", capability: "read", viewer: false, token: true } },
  "local owner": { ...OPERATOR, authority: "local-owner", passwordSet: false },
};
const READS: Record<string, readonly string[]> = {
  appearance: Object.keys(PERSONAS),
  "this-browser": ["operator", "installation approver", "project-limited approver", "viewer", "API token", "read-only token"],
  "your-password": ["operator", "installation approver", "project-limited approver", "viewer", "API token", "read-only token"],
  version: Object.keys(PERSONAS),
  "install-mode": Object.keys(PERSONAS),
  "owner-mode": Object.keys(PERSONAS),
  "task-sizing": ["operator", "installation approver", "viewer", "API token", "read-only token", "local owner"],
  flexible: ["operator", "installation approver", "viewer", "API token", "read-only token", "local owner"],
  "flexible-sign-in": ["operator", "installation approver", "project-limited approver", "API token", "read-only token", "local owner"],
  advanced: Object.keys(PERSONAS),
  "local-mode": ["operator", "installation approver", "project-limited approver", "viewer", "local owner"],
};
const DEPS: GeneralDeps = { updatesVersion: () => "9.9.9", packageVersion: "9.9.9", firstResult: () => null, passwordless: () => true, localModeOn: () => true,
  installMode: () => ({ mode: "team", facts: ["existing-install"], declared: null }), taskSizing: () => ({ on: false, chosen: false, sizer: null, available: "claude", byEnv: false }), flexible: () => ({ on: false }),
  flexibleSignIn: () => ({ state: "none" }), passwordFree: () => false };

function spied(impls: SectionImpls) {
  const calls: Record<string, { summary: ReturnType<typeof vi.fn>; detail: ReturnType<typeof vi.fn> | null }> = {};
  const out: Record<string, SectionImpl<never, never>> = {};
  for (const [id, impl] of Object.entries(impls)) {
    const summary = vi.fn(impl.loadSummary), detail = impl.loadDetail === undefined ? null : vi.fn(impl.loadDetail);
    calls[id] = { summary, detail };
    out[id] = { ...impl, loadSummary: summary, ...(detail === null ? {} : { loadDetail: detail }) };
  }
  return { impls: out, calls };
}
const base = (person: SectionPerson, advanced = false) => ({ person, project: null, now: new Date("2026-11-14T10:00:00Z"), prefs: { theme: "system" as const, accent: "#000000", advanced } });

describe("admission runs before any loader: a denied section is never read", () => {
  test.each(Object.entries(PERSONAS))("%s", (name, person) => {
    for (const asked of [{ section: null, open: false }, { section: "advanced", open: true }]) {
      const passwordless = vi.fn(() => true);
      const { impls, calls } = spied(generalSections({ ...DEPS, passwordless }));
      render(() => renderAreaData("general", impls, base(person), asked));
      for (const section of SETTINGS_SECTIONS.filter(one => one.area === "general")) {
        const admitted = READS[section.id]!.includes(name);
        expect(calls[section.id]!.summary, `${name} × ${section.id}`).toHaveBeenCalledTimes(admitted ? 1 : 0);
        expect(calls[section.id]!.detail?.mock.calls.length ?? 0, `${name} × ${section.id} detail`).toBe(admitted && asked.open && asked.section === section.id ? 1 : 0);
      }
      expect(passwordless, name).toHaveBeenCalledTimes(["operator", "installation approver", "viewer", "API token", "read-only token"].includes(name) ? 1 : 0);
    }
  });

  const synthetic = (policy: Partial<SectionPolicy>, read: SectionDeclaration["read"] = []): SectionDeclaration =>
    ({ ...SETTINGS_SECTIONS.find(one => one.id === "appearance")!, id: "probe", policy: { ...PINNED["settings.group-general"]!, ...policy }, read });
  const ALL = Object.keys(PERSONAS);
  test.each([
    ["an operator's section", synthetic({ role: "operator", roleBrowser: true }), null, ["operator", "local owner"]],
    ["an approver's section", synthetic({ role: "approver", roleBrowser: false }), null, ["operator", "installation approver", "project-limited approver", "API token", "read-only token", "local owner"]],
    ["instance access only", synthetic({ limited: "deny" }), null, ["operator", "installation approver", "viewer", "API token", "read-only token", "local owner"]],
    ["browser sign-ins only", synthetic({ callers: ["cookie"] }), null, ["operator", "installation approver", "project-limited approver", "viewer", "local owner"]],
    ["never the local owner", synthetic({ local: "deny" }), null, ["operator", "installation approver", "project-limited approver", "viewer", "API token", "read-only token"]],
    ["an act row", synthetic({ scope: "act" }), null, ["operator", "installation approver", "project-limited approver", "API token", "local owner"]],
    ["a step-up row", synthetic({ scope: "step-up", callers: ["cookie"] }), null, ["operator", "installation approver", "project-limited approver", "local owner"]],
    ["a page that needs a project, none open", synthetic({ needsProject: true }), null, ["API token", "read-only token"]],
    ["a page that needs a project, one open", synthetic({ needsProject: true }), "/w/a", ALL],
    ["a project collection, none open", synthetic({ limited: "collection" }), null, ["operator", "installation approver", "viewer", "API token", "read-only token", "local owner"]],
    ["a proposal's limited rule", synthetic({ limited: "proposal", project: "proposal" }), "/w/a", []],
    ["a resource's limited rule", synthetic({ limited: "resource" }), "/w/a", []],
    ["an adapter's project", synthetic({ project: "adapter" }), "/w/a", []],
    ["a task's project", synthetic({ project: "task" }), "/w/a", []],
    ["installation settings", synthetic({}, ["installation"]), null, ["operator", "installation approver", "viewer", "API token", "read-only token", "local owner"]],
  ] as const)("%s", (_name, declaration, project, admitted) => {
    for (const [name, person] of Object.entries(PERSONAS)) {
      const loadSummary = vi.fn(() => ({}));
      render(() => renderAreaData("general", { probe: { loadSummary, renderBlock: () => ({ id: "probe", title: "Probe", items: [] }) } } as unknown as SectionImpls, { ...base(person), project }, { section: null, open: false }, [declaration]));
      expect(loadSummary, name).toHaveBeenCalledTimes((admitted as readonly string[]).includes(name) ? 1 : 0);
      expect(admitSection(declaration, person, project).ok, name).toBe((admitted as readonly string[]).includes(name));
    }
  });
  test("an unscoped console has no project opener, so a page needing a project is read with none open", () => {
    expect(admitSection(synthetic({ needsProject: true }), { ...OPERATOR, unscopedConsole: true }).ok).toBe(true);
    expect(admitSection(synthetic({ needsProject: true }), OPERATOR)).toEqual({ ok: false, why: "project" });
    expect(admitSection(synthetic({ scope: "act" }), PERSONAS["read-only token"]!)).toEqual({ ok: false, why: "scope" });
  });
  test("Version: an operator's browser session reads the package's own version with no installation data (no Telegram file)", () => {
    const updatesVersion = vi.fn(() => "9.9.9");
    const read = (person: SectionPerson) => render(() => renderAreaData("general", generalSections({ ...DEPS, updatesVersion, packageVersion: "1.2.3" }), base(person), { section: null, open: false }).sections);
    const operator = serialized(read({ ...OPERATOR, installation: false }));
    expect(operator).toContain('"id":"version"');
    expect(operator).toContain("1.2.3");
    expect(updatesVersion).not.toHaveBeenCalled();
    expect(serialized(read({ ...PERSONAS["installation approver"]!, installation: false }))).not.toContain('"id":"version"');
    expect(updatesVersion).not.toHaveBeenCalled();
  });
  test("Version says when the service and the toolroll command run different builds, with the command, to whoever reads installation data", () => {
    const words = "Your Toolroll service runs 0.9.116, but `toolroll` is 0.9.127. Run `toolroll update --yes` to bring them together.";
    const runtimeDrift = vi.fn(() => words);
    const read = (person: SectionPerson) => render(() => serialized(renderAreaData("general", generalSections({ ...DEPS, runtimeDrift }), base(person), { section: null, open: false }).sections));
    const operator = read(OPERATOR);
    expect(operator).toContain("toolroll update --yes");
    runtimeDrift.mockClear();
    expect(read({ ...OPERATOR, installation: false })).not.toContain("toolroll update --yes");
    expect(read(PERSONAS["project-limited approver"]!)).not.toContain("toolroll update --yes");
    expect(runtimeDrift).not.toHaveBeenCalled();
    expect(render(() => serialized(renderAreaData("general", generalSections({ ...DEPS, runtimeDrift: () => null }), base(OPERATOR), { section: null, open: false }).sections))).not.toContain("toolroll update --yes");
  });
});

describe("what each persona reads and may do on General", () => {
  const page = (person: SectionPerson, advanced = false, open = false) =>
    render(() => serialized(renderAreaData("general", generalSections(DEPS), base(person, advanced), { section: open ? "advanced" : null, open }).sections));
  test("a viewer keeps every read they have today; controls follow what they may change", () => {
    const viewer = page(PERSONAS["viewer"]!);
    for (const id of ["appearance", "this-browser", "your-password", "version", "advanced"]) expect(viewer).toContain(`"id":"${id}"`);
    expect(viewer).toContain("Forget now");
    expect(viewer).toContain('"advanced":"on"');
    expect(viewer).toContain("/settings/passwordless");
    expect(viewer).not.toContain("Open updates");
    expect(viewer).not.toContain("/settings/change/local-mode");
  });
  test("an API token reads the page and changes nothing from it; a project-limited person never sees installation data", () => {
    const token = page(PERSONAS["API token"]!);
    expect(token).not.toContain("Forget now");
    expect(token).not.toContain('/settings/advanced');
    expect(token).not.toContain('"id":"local-mode"');
    expect(token).not.toContain("Open updates");
    expect(page(PERSONAS["API token"]!, false, true)).not.toContain('/settings/monitoring');
    const limited = page(PERSONAS["project-limited approver"]!);
    expect(limited).not.toContain('"id":"version"');
    expect(limited).not.toContain("/settings/passwordless");
  });
  test("an operator's full session turns local mode off on its change document; the local owner is offered a password", () => {
    expect(page(OPERATOR)).toContain('/settings/change/local-mode');
    expect(page(OPERATOR)).toContain("Open updates");
    const owner = page(PERSONAS["local owner"]!);
    expect(owner).toContain("Set a password");
    expect(owner).not.toContain("/settings/change/local-mode");
    expect(owner).not.toContain('"id":"this-browser"');
  });
});

describe("one canonical project", () => {
  const deps = { projects: () => ["/w/a", "/w/b", "/w/hidden"], canOpen: (repo: string) => repo !== "/w/hidden" };
  const at = (query: string) => new URL(`http://x/settings/general${query}`);
  test("the requested project, else the session's, else none; two is a 400; unknown and foreign are the same 404", () => {
    expect(resolveSettingsProject(at("?repo=%2Fw%2Fb"), "/w/a", deps)).toEqual({ ok: true, project: "/w/b", requested: true });
    expect(resolveSettingsProject(at(""), "/w/a", deps)).toEqual({ ok: true, project: "/w/a", requested: false });
    expect(resolveSettingsProject(at(""), null, deps)).toEqual({ ok: true, project: null, requested: false });
    expect(resolveSettingsProject(at("?repo=%2Fw%2Fa&repo=%2Fw%2Fb"), "/w/a", deps)).toMatchObject({ ok: false, status: 400 });
    const unknown = resolveSettingsProject(at("?repo=%2Fnowhere"), "/w/a", deps), foreign = resolveSettingsProject(at("?repo=%2Fw%2Fhidden"), "/w/a", deps);
    expect(unknown).toEqual({ ok: false, status: 404, message: PROJECT_NOT_AVAILABLE });
    expect(foreign).toEqual(unknown);
    expect(resolveSettingsProject(at("?repo="), "/w/a", deps)).toEqual(unknown);
  });
  test("the session-project helper: drawn for A, B opened since, refused with a way back to A", () => {
    const name = (repo: string) => repo.split("/").pop()!;
    const drawnFor = ["/w/a"];
    expect(sessionProjectCheck(drawnFor, "/w/a", name)).toEqual({ ok: true, project: "/w/a" });
    const refused = sessionProjectCheck(drawnFor, "/w/b", name);
    expect(refused).toEqual({ ok: false, rendered: "/w/a", session: "/w/b", message: "a is no longer the open project (b is). Nothing changed." });
    expect(sessionProjectCheck(drawnFor, null, name)).toMatchObject({ ok: false, rendered: "/w/a", session: null });
    expect(sessionProjectCheck([], "/w/a", name)).toMatchObject({ ok: false, rendered: null });
    expect(sessionProjectCheck(["/w/a", "/w/a"], "/w/a", name)).toMatchObject({ ok: false, rendered: null });
    expect(sessionProjectCheck([""], "/w/a", name)).toMatchObject({ ok: false });
  });
});

describe("a change document", () => {
  test("shows its form only to a person who may make the change; nobody else's loaders run", () => {
    const ok = render(() => changeDocumentData("local-mode", generalSections(DEPS), base(OPERATOR), "Enter your password."));
    expect(ok.ok).toBe(true);
    expect(ok.ok ? serialized(ok.doc) : "").toContain('"/settings/local-mode/off"');
    expect(ok.ok ? serialized(ok.doc) : "").toContain("Enter your password.");
    for (const name of ["installation approver", "viewer", "API token", "local owner", "project-limited approver"]) {
      const { impls, calls } = spied(generalSections(DEPS));
      const refused = render(() => changeDocumentData("local-mode", impls, base(PERSONAS[name]!), null));
      expect(refused, name).toMatchObject({ ok: false, status: 403 });
      expect(calls["local-mode"]!.summary, name).not.toHaveBeenCalled();
    }
    expect(render(() => changeDocumentData("appearance", generalSections(DEPS), base(OPERATOR), null))).toMatchObject({ ok: false, status: 404 });
    expect(render(() => changeDocumentData("nothing", generalSections(DEPS), base(OPERATOR), null))).toMatchObject({ ok: false, status: 404 });
    const off = render(() => changeDocumentData("local-mode", generalSections({ ...DEPS, localModeOn: () => false }), base(OPERATOR), null));
    expect(off.ok && serialized(off.doc)).toContain("Local mode is off.");
    expect(off.ok && serialized(off.doc)).not.toContain('"/settings/local-mode/off"');
  });
  test("the sign-in sanitizer keeps a change document's address with its repo and section; secret keys and region fetches never", () => {
    expect(loginReturn("/settings/change/local-mode?repo=%2Fw%2Fa&section=local-mode")).toBe("/settings/change/local-mode?repo=%2Fw%2Fa&section=local-mode");
    expect(loginReturn("/settings/change/local-mode?repo=r&token=t&password=p&csrf=c&api-key=k")).toBe("/settings/change/local-mode?repo=r");
    expect(loginReturn("/settings/change/local-mode?fragment=steps")).toBe("/");
    for (const path of ["/settings/change/", "/settings/change/a/b", "/settings/change/A", "/settings/change/%2e%2e", "/settings/x/y"]) expect(loginReturn(path), path).toBe("/");
    expect(loginReturn("/settings/general?section=advanced")).toBe("/settings/general?section=advanced");
    expect(loginReturn("/settings/computers")).toBe("/settings/computers");
  });
});

describe("retired Settings addresses", () => {
  test("each lands on its section with only its own keys, each named once, and no fragment", () => {
    for (const [id, retirement] of Object.entries(SETTINGS_RETIRED)) {
      const row = ROUTES.find(one => one.id === id)!;
      expect(row.retired, id).toBe(true);
      expect(RETIRED_ROUTES[id], id).toBeDefined();
      const url = new URL(`http://x${row.sample}?${[...retirement.keep.map(key => `${key}=v-${key}`), "token=t", "csrf=c", `${retirement.keep[0] ?? "said"}=again`].join("&")}`);
      const to = RETIRED_ROUTES[id]!(url);
      expect(to).not.toContain("#");
      const landed = new URL(to, "http://x");
      expect(landed.pathname).toBe(retirement.to);
      expect(landed.searchParams.get("section")).toBe(retirement.section);
      expect(landed.searchParams.has("token") || landed.searchParams.has("csrf")).toBe(false);
      if (retirement.keep[0] !== undefined) expect(landed.searchParams.has(retirement.keep[0])).toBe(false);
      for (const key of retirement.keep.slice(1)) expect(landed.searchParams.get(key)).toBe(`v-${key}`);
    }
    expect(settingsRetiredHref({ to: "/settings/general", section: "advanced", keep: ["said"], open: true }, new URL("http://x/settings/advanced?said=Saved"))).toBe("/settings/general?said=Saved&section=advanced&open=1");
    expect(askedSection(new URL("http://x/?section=advanced&open=1"))).toEqual({ section: "advanced", open: true });
    expect(askedSection(new URL("http://x/?section=advanced&section=version"))).toEqual({ section: null, open: false });
    expect(askedSection(new URL("http://x/?section=%3Cscript%3E"))).toEqual({ section: null, open: false });
  });

  test("every General section id is rendered once on General", () => {
    const shown = render(() => renderAreaData("general", generalSections(DEPS), base(OPERATOR), { section: "advanced", open: true }).sections.map(s => s.id));
    for (const id of SETTINGS_SECTIONS.filter(one => one.area === "general").map(one => one.id)) {
      expect(shown.filter(one => one === id).length, id).toBe(1);
    }
    const retired = Object.entries(SETTINGS_RETIRED).filter(([, one]) => one.to === "/settings/general").map(([id]) => ROUTES.find(row => row.id === id)!.sample);
    const pages = ["/settings/general", ...retired].map(path => path.replace(/[/]/g, "\\/"));
    const link = new RegExp(`(?:${pages.join("|")})(?:\\?[^"'\`#\\s]*)?#([a-z][a-z0-9-]*)`, "g");
    const walk = (dir: string): string[] => readdirSync(dir).flatMap(name => {
      const path = join(dir, name);
      return statSync(path).isDirectory() ? walk(path) : /\.(ts|tsx|mjs)$/.test(name) && !/\.test\./.test(name) ? [path] : [];
    });
    const allowed = new Set(SETTINGS_SECTIONS.filter(one => one.area === "general").flatMap(one => [one.id, ...one.oldIds]));
    for (const file of [...walk("src"), ...walk("scripts")]) for (const match of readFileSync(file, "utf8").matchAll(link)) {
      expect(allowed, `${file} #${match[1]}`).toContain(match[1]);
    }
  });
});

describe("the script and proof inventories", () => {
  test.each(SCRIPT_INVENTORY.map(row => [row.id, row] as const))("script %s: exported where it says, sent today by the page it names", async (_id, row) => {
    const module = await import(/* @vite-ignore */ `../${row.module.replace(/\.ts$/, ".js")}`) as Record<string, unknown>;
    expect(module[row.symbol], row.symbol).toBeDefined();
    expect(ROUTES.find(one => one.id === row.today)?.method, row.today).not.toBe("POST");
  });
  test("an area page drawn from the section table carries no page script", () => {
    expect(SETTINGS_SECTIONS.filter(one => one.area === "general").flatMap(one => one.scripts)).toEqual([]);
    const handler = /async function generalPage\([\s\S]*?\n {2}\}\n/.exec(readFileSync(new URL("./settings.ts", import.meta.url), "utf8"))![0];
    expect(handler).not.toContain("functional");
  });
  const REVEALS: Record<string, { file: string; pins: RegExp[] }> = {
    "runner-register": { file: "./pages.ts", pins: [/if \(!authenticateCredential\(who, token\)\.ok\) return again\(/, /oneTimeTokenScreen\(/] },
    "sessions-token": { file: "./people-tokens.ts", pins: [/oneTimeTokenScreen\(/, /title: "API token"/] },
    "people-invite": { file: "./people-tokens.ts", pins: [/oneTimeInviteScreen\(/] },
  };
  test("every one-time reveal is listed, and its handler answers on a forceSensitive document", () => {
    expect(PROOF_INVENTORY.filter(row => row.reveal === "once").map(row => row.id).sort()).toEqual(Object.keys(REVEALS).sort());
    for (const [id, { file, pins }] of Object.entries(REVEALS)) {
      const source = readFileSync(new URL(file, import.meta.url), "utf8");
      for (const pin of pins) expect(source, id).toMatch(pin);
    }
    expect(readFileSync(new URL("./one-time-secret.ts", import.meta.url), "utf8")).toMatch(/forceSensitive:\s*true/);
    expect(PROOF_INVENTORY.find(row => row.id === "runner-register")).toMatchObject({ proof: "credential", passwordless: "refused", sso: "accepted", routes: ["/fleet/runner/register"] });
    expect(PROOF_INVENTORY.find(row => row.id === "runner-retire")).toMatchObject({ proof: "step-up", routes: ["/fleet/runner/retire"] });
  });

  test("oneTimeChangeDocScreen honors SSO step-up (fresh false/true) and returnTo, and oneTimeProjectDeleteScreen is removed", () => {
    expect("oneTimeProjectDeleteScreen" in oneTimeSecret).toBe(false);
    const makeDoc = () =>
      oneTimeSecret.oneTimeChangeDocScreen({
        title: "Interactive agent threads",
        sectionId: "flexible-change",
        backHref: "/settings/general",
        form: {
          id: "flexible-form",
          proof: "flexible-switch-on",
          action: "/settings/flexible",
          native: true,
          hidden: { enabled: "on" },
          fields: [],
        },
      });

    const unconfirmed = htmlString(
      requestContext.run(
        { csrf: "csrf-1", returnTo: "/settings/change/flexible", sso: { label: "Okta", fresh: false } },
        makeDoc,
      ).body!,
    );
    expect(unconfirmed).toContain('type="hidden" name="password" value=""');
    expect(unconfirmed).toContain('data-sso-step-up="confirm"');
    expect(unconfirmed).toContain("Confirm with Okta");
    expect(unconfirmed).toContain("/login/sso?reauth=1&amp;return=%2Fsettings%2Fchange%2Fflexible");
    expect(unconfirmed).not.toContain('type="password"');

    const confirmed = htmlString(
      requestContext.run(
        { csrf: "csrf-1", returnTo: "/settings/change/flexible", sso: { label: "Okta", fresh: true } },
        makeDoc,
      ).body!,
    );
    expect(confirmed).toContain('type="hidden" name="password" value=""');
    expect(confirmed).toContain('data-sso-step-up="confirmed"');
    expect(confirmed).toContain("Confirmed with Okta");
    expect(confirmed).not.toContain('type="password"');
  });
});
