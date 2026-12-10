/**
 * Settings sections (the eight settings plan v2 §2): admission, data scope and action capability decided BEFORE any
 * of a section's readers run, the one canonical project a Settings page shows, the check a session-bound act makes
 * against the project its form was rendered for, and the General area's sections.
 *
 * - `admitSection` runs the section's pinned route policy (the console's own `holdsRole`, callers, the project-limited
 *   and local-owner rules) and its named read checks. A section it refuses is never loaded, drawn or sent.
 * - Loaders get only a `SectionContext`: the admitted person, the canonical project, the clock, the person's own view
 *   preferences, and the data scopes and act capabilities admission decided. Never the request.
 * - `renderArea` draws an area's admitted sections: each section's summary, and its detail only when asked
 *   (`?section=<id>&open=1`); `changeDocument` draws one section's change document.
 *
 * Nothing here proves an act: every form posts to its existing route, which proves it again.
 */
import type {
  SettingsBlockItem,
  SettingsFormSpec,
  SettingsSectionBlock,
} from "../browser/views/settings-types.js";
import type { SettingsGroup } from "../settings-data.js";
import { ADVANCED_PAGES } from "../advanced-view.js";
import { accentNote, ACCENT_PRESETS } from "../accent-colors.js";
import type { Authority } from "../local-owner.js";
import { installModeLine, justMeAllowed, TEAM_FACT_WORDS, type InstallModeRead, type TeamFact } from "../install-mode.js";
import { OWNER_MODE_OTHER_ACCESS_WORDS, OWNER_MODE_WARNING, type OwnerModeRead } from "../owner-mode.js";
import { signInCheckWords, statusCheck, type SignInStatus } from "../agent-thread/sign-in.js";
import { evaluateRoutePolicy, holdsRole, type RoutePrincipal } from "./route-policy.js";
import type { LimitedAccess, ProjectResolver } from "./route-table.js";
import { changeDocumentOf, changeHref, sectionHref, SETTINGS_SECTIONS, type SectionDeclaration, type SectionGate, type SettingsArea } from "./settings-section-table.js";

// ---- who is asking -------------------------------------------------------------------------------------------------

/** The person a Settings page is drawn for, as the console proved them (no request, no cookie). */
export type SectionPerson = {
  readonly name: string;
  readonly via: "cookie" | "bearer";
  readonly role: "approver" | "viewer";
  /** A browser session's own authority (an API token is full). */
  readonly authority: Authority;
  readonly operator: boolean;
  /** A project-limited account. */
  readonly restricted: boolean;
  /** Installation-wide settings are theirs to see (settingsHome's `!minimal`). */
  readonly installation: boolean;
  /** The demo's sandbox (it registers and retires nothing). */
  readonly demo: boolean;
  readonly passwordSet: boolean;
  /** The request's proven capability, exactly as the console hands it to evaluateRoutePolicy (serve.ts): an API
   * token's own scope (a read token reads, whatever its person's role), else the person's role. */
  readonly principal: RoutePrincipal;
  /** The console shows every project with none open (no opener), so `needsProject` never applies. */
  readonly unscopedConsole: boolean;
};

/** Whether one named check holds for this person. */
function gateHolds(gate: SectionGate, person: SectionPerson): boolean {
  switch (gate) {
    case "installation": return person.installation && !person.restricted;
    case "cookie-session": return person.via === "cookie";
    case "full-session": return person.via === "cookie" && person.authority === "full";
    // An instance operator's browser session, as the old handlers' inline `operator` read it.
    case "operator": return person.via === "cookie" && person.operator;
    case "approver": return person.role === "approver";
    case "password-holder": return !(person.via === "cookie" && person.authority !== "full" && !person.passwordSet);
    case "whole-installation": return !person.restricted;
    case "not-demo": return !person.demo;
  }
}

export type Admission =
  | { readonly ok: true; readonly scopes: ReadonlySet<string>; readonly can: Readonly<Record<string, boolean>> }
  | { readonly ok: false; readonly why: "caller" | "scope" | "project" | "local" | "limited" | "role" | `read:${SectionGate}` };

/**
 * READ admission, then DATA SCOPE and ACTION CAPABILITY, for one section, in the console's own order and with its own
 * functions: the local owner's mark; evaluateRoutePolicy with the request's proven capability (callers, scope, then the
 * project: the project-limited rule and a project the page needs); holdsRole; then the section's own read checks.
 * Runs before any of the section's loaders.
 */
/** The project resolvers and project-limited rules a Settings section may carry; anything else is refused. */
const SECTION_RESOLVERS: ReadonlySet<ProjectResolver> = new Set<ProjectResolver>(["none", "session", "form", "form-path"]);
const SECTION_LIMITED: ReadonlySet<LimitedAccess> = new Set<LimitedAccess>(["deny", "collection", "unscoped", "self", "conversation"]);

export function admitSection(declaration: Pick<SectionDeclaration, "policy" | "read" | "scope" | "act">, person: SectionPerson, project: string | null = null): Admission {
  const policy = declaration.policy;
  if (person.via === "cookie" && person.authority !== "full" && policy.local !== "allow") return { ok: false, why: "local" };
  let why: "limited" | "project" | null = null;
  const projectAdmits = (source: ProjectResolver): boolean => {
    // Only the project rules Settings sections are built for: a section page resolves no other kind of object (a task,
    // a run, a proposal, a conversation, an adapter), so any other resolver or limited rule is refused before a loader
    // runs rather than approximated (fail closed; Codex settings F0 r2).
    if (!SECTION_RESOLVERS.has(source) || !SECTION_LIMITED.has(policy.limited)) { why = "project"; return false; }
    // guards.ts projectRequestAllowed: what a project-limited account may do here, by the policy's `limited` column.
    if (person.restricted && (policy.limited === "deny" || policy.limited === "conversation")) { why = "limited"; return false; }
    if (person.restricted && policy.limited !== "unscoped" && policy.limited !== "self" && project === null) { why = "limited"; return false; }
    // serve.ts handleGet: a browser session with nothing open is sent to the opener first where the page needs one.
    if (policy.needsProject && person.via === "cookie" && project === null && !person.unscopedConsole) { why = "project"; return false; }
    return true;
  };
  const checked = evaluateRoutePolicy(policy, person.principal, projectAdmits);
  if (!checked.ok) return { ok: false, why: checked.reason === "project" ? why ?? "project" : checked.reason };
  if (!holdsRole(policy, person, name => name === person.name && person.operator)) return { ok: false, why: "role" };
  for (const gate of declaration.read) if (!gateHolds(gate, person)) return { ok: false, why: `read:${gate}` };
  const scopes = new Set(Object.entries(declaration.scope).filter(([, gates]) => gates.every(gate => gateHolds(gate, person))).map(([name]) => name));
  const can = Object.fromEntries(Object.entries(declaration.act).map(([act, gates]) => [act, gates.every(gate => gateHolds(gate, person))]));
  return { ok: true, scopes, can };
}

// ---- the one project a Settings page shows (plan v2 §2.3) ---------------------------------------------------------

export type ProjectResolution = { readonly ok: true; readonly project: string | null; readonly requested: boolean } | { readonly ok: false; readonly status: 400 | 404; readonly message: string };
/** One message for an unknown project and a foreign one, so nothing says whether it exists. */
export const PROJECT_NOT_AVAILABLE = "That project is not available in this workspace.";

/**
 * The canonical project of a Settings request, decided once before admission: the one `repo` it names (two is a 400),
 * else the session's open project, else none. A named project must be one this console shows AND one this person may
 * open; anything else is one 404 with the same words.
 */
export function resolveSettingsProject(url: URL, session: string | null, deps: { readonly projects: () => readonly string[]; readonly canOpen: (repo: string) => boolean }): ProjectResolution {
  const named = url.searchParams.getAll("repo");
  if (named.length > 1) return { ok: false, status: 400, message: "Name one project." };
  if (named.length === 1) {
    const repo = named[0]!;
    if (repo === "" || !deps.projects().includes(repo) || !deps.canOpen(repo)) return { ok: false, status: 404, message: PROJECT_NOT_AVAILABLE };
    return { ok: true, project: repo, requested: true };
  }
  return { ok: true, project: session, requested: false };
}

export type SessionProjectCheck = { readonly ok: true; readonly project: string } | { readonly ok: false; readonly rendered: string | null; readonly session: string | null; readonly message: string };
/**
 * Round 2, change 2: immediately before a session-bound act (operating mode, setup, control), the project the form was
 * drawn for (its hidden `repo`) must still be the session's open project. Another tab may have opened a different one
 * since; then nothing changes and the person is offered to open the drawn project again.
 */
export function sessionProjectCheck(posted: readonly string[], session: string | null, projectName: (repo: string) => string): SessionProjectCheck {
  if (posted.length !== 1 || posted[0] === "") return { ok: false, rendered: null, session, message: "This form names no project. Open the project and try again." };
  const rendered = posted[0]!;
  if (session === null || rendered !== session) {
    return { ok: false, rendered, session, message: `${projectName(rendered)} is no longer the open project${session === null ? "" : ` (${projectName(session)} is)`}. Nothing changed.` };
  }
  return { ok: true, project: rendered };
}

// ---- what a section is given ----------------------------------------------------------------------------------------

/** A person's own view preferences, as their request carries them (presentation only). */
type SectionPrefs = { readonly theme: "system" | "light" | "dark"; readonly accent: string; readonly advanced: boolean; readonly swipeDecide?: boolean };

type SectionContext = {
  readonly person: SectionPerson;
  readonly project: string | null;
  readonly now: Date;
  readonly prefs: SectionPrefs;
  /** The data scopes and act capabilities admission decided for this section. */
  readonly scopes: ReadonlySet<string>;
  readonly can: Readonly<Record<string, boolean>>;
};

type SectionView<S, D> = {
  readonly declaration: SectionDeclaration;
  readonly ctx: SectionContext;
  readonly summary: S;
  readonly detail: D | null;
  /** This section is the one `?section=` names. */
  readonly asked: boolean;
  /** The attributes its root element carries (`data-section`, and focus for the asked one). */
  readonly attrs: Readonly<Record<string, string | null>>;
};

type ChangeDocData = {
  group?: SettingsGroup | "general" | "computers";
  title: string;
  lead?: string;
  sectionId: string;
  sectionTitle?: string;
  backHref: string;
  problem?: string | null;
  paragraphs?: readonly string[];
  notes?: readonly string[];
  bullets?: readonly string[];
  facts?: ReadonlyArray<{ label: string; value: string; mono?: boolean }>;
  secretReveal?: { label: string; value: string; note: string } | null;
  form?: SettingsFormSpec | null;
  cancelHref?: string | null;
  cancelLabel?: string;
};

export type SectionImpl<S = unknown, D = unknown> = {
  /** The section's summary facts, or null when it has nothing to show this person. */
  readonly loadSummary: (ctx: SectionContext) => S | null;
  /** Its detail, read only on `?section=<id>&open=1`. */
  readonly loadDetail?: (ctx: SectionContext) => D;
  readonly renderBlock: (view: SectionView<S, D>) => SettingsSectionBlock;
  readonly renderChangeData?: (view: Omit<SectionView<S | null, D>, "summary"> & { summary: S | null; problem: string | null; document: string }) => ChangeDocData;
  /** What a person without the act capability hears on the change document. */
  readonly refusal?: string;
};
export type SectionImpls = Readonly<Record<string, SectionImpl<never, never>>>;

/** What `?section=` and `open=1` ask for (one value each, else nothing). */
export function askedSection(url: URL): { section: string | null; open: boolean } {
  const sections = url.searchParams.getAll("section");
  const section = sections.length === 1 && /^[a-z][a-z-]{0,39}$/.test(sections[0]!) ? sections[0]! : null;
  return { section, open: section !== null && url.searchParams.getAll("open").length === 1 && url.searchParams.get("open") === "1" };
}

/** What a page hands its sections: the admitted person, the canonical project, the clock and their own preferences. */
export type SectionBase = { person: SectionPerson; project: string | null; now: Date; prefs: SectionPrefs };
type Base = SectionBase;

export type ChangeDataAnswer = { ok: true; title: string; doc: ChangeDocData } | { ok: false; status: 403 | 404; message: string };

/** Declarative SettingsSectionBlock[] for React+SSR area views. */
export function renderAreaData(
  area: SettingsArea,
  impls: SectionImpls,
  base: Base,
  asked: { section: string | null; open: boolean },
  declarations: readonly SectionDeclaration[] = SETTINGS_SECTIONS,
): { sections: SettingsSectionBlock[]; jump: Array<{ id: string; title: string }>; shown: string[] } {
  const sections: SettingsSectionBlock[] = [];
  const jump: Array<{ id: string; title: string }> = [];
  const shown: string[] = [];
  for (const declaration of declarations.filter(one => one.area === area)) {
    const impl = impls[declaration.id] as SectionImpl<unknown, unknown> | undefined;
    if (impl === undefined) throw new Error(`settings section ${declaration.id} has no implementation`);
    const admitted = admitSection(declaration, base.person, base.project);
    if (!admitted.ok) continue;
    const ctx: SectionContext = { ...base, scopes: admitted.scopes, can: admitted.can };
    const summary = impl.loadSummary(ctx);
    if (summary === null) continue;
    const isAsked = asked.section === declaration.id;
    const detail = isAsked && asked.open && declaration.opens && impl.loadDetail !== undefined ? impl.loadDetail(ctx) : null;
    sections.push(impl.renderBlock({ declaration, ctx, summary, detail, asked: isAsked, attrs: { "data-section": declaration.id, tabindex: isAsked ? "-1" : null } }));
    jump.push({ id: declaration.id, title: declaration.title });
    shown.push(declaration.id);
  }
  return { sections, jump, shown };
}

/** Declarative ChangeDocData for static React SSR change documents. */
export function changeDocumentData(id: string, impls: SectionImpls, base: Base, problem: string | null): ChangeDataAnswer {
  const change = changeDocumentOf(id);
  const declaration = change?.section;
  const impl = declaration === undefined ? undefined : impls[declaration.id] as SectionImpl<unknown, unknown> | undefined;
  if (change === undefined || declaration === undefined || impl?.renderChangeData === undefined) return { ok: false, status: 404, message: "There's no page at this address." };
  const admitted = admitSection(declaration, base.person, base.project);
  if (!admitted.ok || admitted.can[change.act] !== true) return { ok: false, status: 403, message: impl.refusal ?? "You can't change this here." };
  const ctx: SectionContext = { ...base, scopes: admitted.scopes, can: admitted.can };
  const docData = impl.renderChangeData({ declaration, ctx, summary: impl.loadSummary(ctx), detail: null, asked: true, attrs: {}, problem, document: change.id });
  return { ok: true, title: docData.title, doc: docData };
}

// ---- General (/settings/general) ------------------------------------------------------------------------------------

/** What General's sections read, none of it from the request. */
export type GeneralDeps = {
  /** The version Settings → Updates reports to this person (null where updates aren't set up here). */
  readonly updatesVersion: (name: string) => string | null;
  /** The service and the `toolroll` command run different builds: what to say, with the fix (null when they agree). */
  readonly runtimeDrift?: () => string | null;
  readonly packageVersion: string;
  /** When the first Ready result arrived, in words. */
  readonly firstResult: (now: Date) => string | null;
  readonly passwordless: () => boolean;
  /** Local mode as saved: on, or not. */
  readonly localModeOn: () => boolean;
  /** Where `toolroll up` saved this install's first password, as it reads on the computer running Toolroll (login-help.ts
   * loginHelpOf): null when none is saved (a password-free install never writes one). */
  readonly savedLogin?: () => string | null;
  /** The install's solo or team mode, as the server derives it now (install-mode.ts). */
  readonly installMode: () => InstallModeRead;
  /** The install's Fast or Secure owner mode, as the server derives it now (owner-mode.ts). */
  readonly ownerMode?: () => OwnerModeRead;
  /** Task sizing by a quick model call, as saved (task-sizing.ts taskSizingSetting). */
  readonly taskSizing: () => { on: boolean; chosen: boolean; sizer: "claude" | "jev" | null; available: "claude" | "jev"; byEnv: boolean };
  /** Interactive agent threads (beta), as saved (flexible-available.ts flexibleSetting). */
  readonly flexible: () => { on: boolean };
  /** A person's own Claude sign-in for threads, from its record only (flexible-sign-in.ts flexibleSignInStatus). */
  readonly flexibleSignIn: (name: string) => SignInStatus;
  /** A laptop install whose owner never set a password (task-outcome-cli.ts passwordFreeOwner): no credential act can
   * succeed here yet. */
  readonly passwordFree: () => boolean;
};

const ACCENT_CHOICES = ACCENT_PRESETS.slice(0, 6);
const back = "/settings/general";

function appearanceSection(): SectionImpl<SectionPrefs> {
  return {
    loadSummary: ctx => ctx.prefs,
    renderBlock: ({ summary: prefs }) => {
      const custom = ACCENT_CHOICES.some(one => one.hex === prefs.accent) ? null : prefs.accent;
      const accentNoteWords = accentNote(prefs.accent);
      return {
        id: "appearance",
        title: "Appearance",
        state: " · saved for this browser",
        items: [
          {
            type: "form",
            form: {
              action: "/settings/appearance",
              hidden: { return: back },
              fields: [
                {
                  kind: "segment",
                  name: "theme",
                  label: "Theme",
                  hint: "Light, dark, or whatever this device uses.",
                  current: prefs.theme,
                  items: [["system", "Match device"], ["light", "Light"], ["dark", "Dark"]],
                },
              ],
              save: null,
            },
          },
          {
            type: "form",
            form: {
              id: "accent",
              proof: "appearance",
              action: "/settings/appearance",
              gate: true,
              hidden: { return: back },
              fields: [
                {
                  kind: "select",
                  name: "accent",
                  label: "Accent",
                  hint: "Buttons, focus and what needs you.",
                  current: prefs.accent,
                  items: [
                    ...ACCENT_CHOICES.map(one => [one.hex, one.id === "ink" ? "Ink (default)" : one.name] as const),
                    ...(custom === null ? [] : [[custom, `Your own colour (${custom})`] as const]),
                  ],
                },
                ...(accentNoteWords === null ? [] : [{ kind: "note" as const, text: accentNoteWords }]),
              ],
            },
          },
          {
            type: "disclose",
            label: "Use your own colour",
            open: custom !== null,
            items: [
              {
                type: "form",
                form: {
                  id: "accent-picker",
                  proof: "appearance",
                  action: "/settings/appearance",
                  gate: true,
                  hidden: { return: back },
                  fields: [{ kind: "color", name: "accent", label: "Colour picker", hint: "Pick any swatch for buttons, focus and what needs you.", value: prefs.accent, ariaLabel: "Pick a colour" }],
                },
              },
              {
                type: "form",
                form: {
                  id: "accent-own",
                  proof: "appearance",
                  action: "/settings/appearance",
                  gate: true,
                  hidden: { return: back },
                  fields: [
                    {
                      kind: "input",
                      id: "accent-hex",
                      name: "accent",
                      label: "Hex code",
                      hint: "Six hex digits, like #3b82f6.",
                      value: custom ?? "",
                      placeholder: "#3b82f6",
                      required: true,
                      pattern: "#?[0-9a-fA-F]{6}",
                      spellCheck: false,
                      autoComplete: "off",
                      ariaLabel: "Your own colour",
                    },
                  ],
                },
              },
            ],
          },
          {
            type: "form",
            form: {
              id: "swipe-decide",
              action: "/settings/appearance",
              hidden: { return: back },
              fields: [
                {
                  kind: "segment",
                  name: "swipeDecide",
                  label: "Swipe to decide",
                  hint: "Triage what needs you and Roadmap Inbox as cards on this device.",
                  current: prefs.swipeDecide === true ? "on" : "off",
                  items: [["off", "Off"], ["on", "On"]],
                },
              ],
              save: null,
            },
          },
        ],
      };
    },
  };
}

function thisBrowserSection(): SectionImpl<{ forget: boolean }> {
  return {
    loadSummary: ctx => ({ forget: ctx.can["forget"] === true }),
    renderBlock: ({ summary }) => ({
      id: "this-browser",
      title: "This browser",
      items: [
        {
          type: "note",
          text: "Remembered password: after you type your password, standard approvals skip it on this computer for 15 minutes.",
        },
        ...(summary.forget
          ? [
              {
                type: "form" as const,
                form: {
                  action: "/session/forget-password",
                  hidden: { return: back },
                  save: { label: "Forget now", sm: true },
                  fields: [],
                },
              },
            ]
          : []),
      ],
    }),
  };
}

function yourPasswordSection(deps: GeneralDeps): SectionImpl<{ passwordless: boolean | null }> {
  return {
    // Passwordless's state is installation data: read only for a person whose scope includes it.
    loadSummary: ctx => ({ passwordless: ctx.scopes.has("passwordless") ? deps.passwordless() : null }),
    renderBlock: ({ summary }) => {
      const saved = deps.savedLogin?.() ?? null;
      const items: SettingsBlockItem[] = [
        saved === null
          ? { type: "note", text: "Forgot it? On the computer running Toolroll, run", code: "toolroll password reset" }
          : { type: "note", text: "Your first password is saved on the computer running Toolroll. To read it, run", code: `cat ${saved}` },
      ];
      if (summary.passwordless !== null) {
        items.push({
          type: "actions",
          actions: [
            {
              label: `Passwordless: ${summary.passwordless ? "On" : "Off"} · Change`,
              href: "/settings/passwordless",
              sm: true,
            },
          ],
        });
      }
      return { id: "your-password", title: "Your password", items };
    },
  };
}

function versionSection(deps: GeneralDeps): SectionImpl<{ version: string; firstResult: string | null; updates: boolean; drift: string | null }> {
  return {
    loadSummary: ctx => {
      // Settings → Updates' version is installation data; an operator's browser session always has the package's own.
      const version = (ctx.scopes.has("updates-version") ? deps.updatesVersion(ctx.person.name) : null) ?? (ctx.scopes.has("package-version") ? deps.packageVersion : null);
      // Which build the service and the command run is installation data too.
      const drift = ctx.scopes.has("updates-version") ? deps.runtimeDrift?.() ?? null : null;
      return version === null ? null : { version, firstResult: deps.firstResult(ctx.now), updates: ctx.can["updates"] === true, drift };
    },
    renderBlock: ({ summary }) => ({
      id: "version",
      title: "Version",
      items: [
        { type: "facts", rows: [{ label: "Toolroll", value: summary.version, mono: true }] },
        ...(summary.firstResult ? [{ type: "note" as const, text: summary.firstResult }] : []),
        ...(summary.drift ? [{ type: "info" as const, text: summary.drift }] : []),
        ...(summary.updates
          ? [{ type: "actions" as const, actions: [{ label: "Open updates", href: "/settings/updates", variant: "ghost" as const, sm: true }] }]
          : []),
      ],
    }),
  };
}

type AdvancedSummary = { on: boolean; canSwitch: boolean };
/** Settings → Advanced, retired to General (F0): the switch always; every advanced page on request. */
function advancedSection(): SectionImpl<AdvancedSummary, readonly { title: string; href: string; words: string }[]> {
  return {
    loadSummary: ctx => ({ on: ctx.prefs.advanced, canSwitch: ctx.can["switch"] === true }),
    // Operator-only pages are listed only to an operator (their data scope).
    loadDetail: ctx => ADVANCED_PAGES.filter(one => one.operator !== true || ctx.scopes.has("operator-pages")),
    renderBlock: ({ declaration, summary, detail }) => ({
      id: "advanced",
      title: "Show advanced features",
      state: summary.on ? " · on" : " · off",
      lead: "Flows, other computers, spend limits, operating modes and the rest, in your menus. They keep working either way.",
      // `show-advanced`: the old page's switch keeps its id, for links and bookmarks.
      right: {
        id: "show-advanced",
        items: summary.canSwitch
          ? [{ type: "form" as const, form: { action: "/settings/advanced", hidden: { advanced: summary.on ? "off" : "on" }, save: { label: summary.on ? "Turn off" : "Turn on", sm: true }, fields: [] } }]
          : [],
      },
      items: [
        detail === null
          ? {
              type: "actions",
              actions: [
                {
                  label: "See advanced pages",
                  href: `${sectionHref(declaration, { open: true })}#advanced`,
                  variant: "ghost",
                  sm: true,
                },
              ],
            }
          : {
              type: "links",
              links: detail.map(one => ({ label: one.title, href: one.href, sub: one.words })),
            },
      ],
    }),
  };
}

type LocalSummary = { owner: boolean; turnOff: boolean };
/** Local mode, said once: the local owner without a password is offered one; an operator's full session turns it off on
 * its change document (a step-up). */
function localModeSection(deps: GeneralDeps): SectionImpl<LocalSummary> {
  return {
    loadSummary: ctx => {
      if (!deps.localModeOn()) return null;
      const owner = ctx.person.authority !== "full";
      if (owner) return ctx.person.passwordSet ? null : { owner, turnOff: false };
      return ctx.can["turn-off"] === true ? { owner, turnOff: true } : null;
    },
    renderBlock: ({ declaration, summary }) => summary.owner
      ? {
          id: "local-mode",
          title: "Let agents work on their own",
          lead: "Agents can work on their own, merge and release only after you set a password.",
          items: [{ type: "actions", actions: [{ label: "Set a password", href: "/password/set?next=%2Fsettings%2Fgeneral", sm: true }] }],
        }
      : {
          id: "local-mode",
          title: "Local mode",
          state: " · on",
          lead: "A browser on this computer can file tasks, approve plans and add projects without your password.",
          items: [{ type: "actions", actions: [{ label: "Turn off local mode", href: changeHref(declaration.changes[0]!), sm: true }] }],
        },
    refusal: "An instance operator signed in with a password turns off local mode.",
    renderChangeData: ({ declaration, summary, problem }) => {
      const home = sectionHref(declaration);
      const title = "Turn off local mode";
      if (summary === null || !summary.turnOff) {
        return {
          group: "general",
          title,
          sectionId: "local-mode-off",
          backHref: home,
          paragraphs: ["Local mode is off. This computer's browser signs in with a password."],
          cancelHref: home,
          cancelLabel: "Back to General",
        };
      }
      return {
        group: "general",
        title,
        sectionId: "local-mode-off",
        backHref: home,
        problem,
        paragraphs: [
          "Local mode lets a browser on this computer file tasks, approve plans and add projects without a password. Turned off, every browser signs in with a password, and the local owner's sessions and links stop working. You can't turn it back on here.",
        ],
        form: {
          id: "local-mode-form",
          proof: "local-mode-off",
          action: "/settings/local-mode/off",
          native: true,
          save: { label: "Turn off" },
          confirm: title,
          fields: [],
        },
        cancelHref: home,
      };
    },
  };
}

type InstallModeSummary = { mode: InstallModeRead["mode"]; facts: TeamFact[]; canSwitch: boolean; offered: boolean };
/** Solo or team, in one line. An instance operator's full session is offered "It's just me" while only history (an
 * install from before solo, a person since removed) says team; its change document asks for the password. */
function installModeSection(deps: GeneralDeps): SectionImpl<InstallModeSummary> {
  return {
    loadSummary: ctx => {
      const read = deps.installMode();
      const canSwitch = ctx.can["just-me"] === true;
      return { mode: read.mode, facts: read.facts, canSwitch, offered: canSwitch && justMeAllowed(read) };
    },
    renderBlock: ({ declaration, summary }) => {
      const line = installModeLine(summary.mode);
      return {
        id: "install-mode",
        title: line.label,
        lead: line.words,
        items: summary.offered
          ? [{ type: "actions", actions: [{ label: "It's just me", href: changeHref(declaration.changes[0]!), sm: true }] }]
          : [],
      };
    },
    refusal: "An instance operator signed in with a password says it's just them.",
    renderChangeData: ({ declaration, summary, problem }) => {
      const home = sectionHref(declaration);
      const title = "It's just me";
      const blocked = summary === null ? [] : summary.facts.filter(fact => fact !== "existing-install" && !fact.endsWith("-added"));
      if (summary === null || summary.mode === "solo") {
        return { group: "general", title, sectionId: "install-mode", backHref: home, paragraphs: ["This install is solo."], cancelHref: home, cancelLabel: "Back to General" };
      }
      if (!summary.offered) {
        return { group: "general", title, sectionId: "install-mode", backHref: home, problem: blocked.map(fact => TEAM_FACT_WORDS[fact]).join(" "), cancelHref: home, cancelLabel: "Back to General" };
      }
      return {
        group: "general",
        title,
        sectionId: "install-mode",
        backHref: home,
        problem,
        paragraphs: [
          "Approvals and Accept then need only you signed in. Signing in, tokens and connecting things still ask for your password. If anyone joins, this install switches back to Team.",
        ],
        form: {
          id: "just-me-form",
          proof: "install-solo",
          action: "/settings/install-mode/solo",
          native: true,
          save: { label: title },
          confirm: title,
          fields: [],
        },
        cancelHref: home,
      };
    },
  };
}

type OwnerModeSummary = { mode: OwnerModeRead["mode"]; explicit: boolean; otherAccess: boolean; canSwitch: boolean };
/** Fast or Secure owner mode (plan-v2 §Slice B #1 & Decision 7): switching to Secure is one tap; switching to Fast
 * asks for a password or passkey once on its change document. */
function ownerModeSection(deps: GeneralDeps): SectionImpl<OwnerModeSummary> {
  return {
    loadSummary: ctx => {
      const read = deps.ownerMode?.() ?? { mode: "secure" as const, explicit: false, updatedBy: null, updatedAt: null, reason: "other-access" as const, owner: null, otherAccess: true };
      return { mode: read.mode, explicit: read.explicit, otherAccess: read.otherAccess === true, canSwitch: ctx.can["switch"] === true };
    },
    renderBlock: ({ declaration, summary }) => ({
      id: "owner-mode",
      title: "Fast or Secure mode",
      state: summary.mode === "fast" ? " · Fast" : " · Secure",
      lead: summary.mode === "fast"
        ? `Fast (no passwords for you). ${OWNER_MODE_WARNING}`
        : summary.otherAccess
          ? `${OWNER_MODE_OTHER_ACCESS_WORDS}. ${OWNER_MODE_WARNING}`
          : `Secure (password for setup and approvals). ${OWNER_MODE_WARNING}`,
      items: !summary.canSwitch || summary.otherAccess
        ? []
        : summary.mode === "fast"
          ? [{
              type: "form" as const,
              form: {
                action: "/settings/owner-mode",
                hidden: { mode: "secure" },
                save: { label: "Switch to Secure", sm: true },
                fields: [],
              },
            }]
          : [{ type: "actions" as const, actions: [{ label: "Switch to Fast", href: changeHref(declaration.changes[0]!), sm: true }] }],
    }),
    refusal: "An instance operator signed in with a password changes Fast or Secure mode.",
    renderChangeData: ({ declaration, summary, problem }) => {
      const home = sectionHref(declaration);
      const isFast = summary?.mode === "fast";
      const title = isFast ? "Switch to Secure mode" : "Switch to Fast mode";
      if (summary === null) {
        return { group: "general", title, sectionId: "owner-mode", backHref: home, paragraphs: [OWNER_MODE_WARNING], cancelHref: home, cancelLabel: "Back to General" };
      }
      if (summary.otherAccess) {
        return {
          group: "general",
          title,
          sectionId: "owner-mode",
          backHref: home,
          problem,
          paragraphs: [`${OWNER_MODE_OTHER_ACCESS_WORDS}.`, OWNER_MODE_WARNING],
          cancelHref: home,
          cancelLabel: "Back to General",
        };
      }
      if (isFast) {
        return {
          group: "general",
          title,
          sectionId: "owner-mode",
          backHref: home,
          problem,
          paragraphs: [
            "Secure (password for setup and approvals). Builds stay restricted and setup changes ask for your password.",
          ],
          form: {
            id: "owner-mode-form",
            action: "/settings/owner-mode",
            native: true,
            save: { label: "Switch to Secure" },
            hidden: { mode: "secure" },
            fields: [],
          },
          cancelHref: home,
        };
      }
      return {
        group: "general",
        title,
        sectionId: "owner-mode",
        backHref: home,
        problem,
        paragraphs: [
          "Fast (no passwords for you). Everyday setup, routing, network, checks and landings need no password from your browser session.",
          OWNER_MODE_WARNING,
        ],
        form: {
          id: "owner-mode-form",
          proof: "owner-mode-fast",
          action: "/settings/owner-mode",
          native: true,
          save: { label: "Switch to Fast" },
          confirm: title,
          hidden: { mode: "fast" },
          fields: [],
        },
        cancelHref: home,
      };
    },
  };
}

/** Settings → General's task sizing, said in words: off is the default. */
const TASK_SIZING_OFF_WORDS = "Off: no model call before you approve; uncertain tasks get a plan first.";
const SIZER_NAME = { claude: "Claude Haiku, on your plan", jev: "Jev via OpenRouter, your credit" } as const;
const SIZER_SHORT = { claude: "Claude Haiku", jev: "Jev via OpenRouter" } as const;
type TaskSizingSummary = { on: boolean; byEnv: boolean; canSwitch: boolean; sizer: "claude" | "jev" | null; available: "claude" | "jev"; moved: boolean };
/** Task sizing by a quick model call: its state in one line; an instance operator turns it on or off on its change
 * document (a step-up). */
function taskSizingSection(deps: GeneralDeps): SectionImpl<TaskSizingSummary> {
  return {
    loadSummary: ctx => {
      const read = deps.taskSizing();
      return { on: read.on && !read.byEnv, byEnv: read.byEnv, canSwitch: ctx.can["switch"] === true, sizer: read.sizer, available: read.available, moved: read.chosen && !read.on };
    },
    renderBlock: ({ summary }) => ({
      id: "task-sizing",
      title: `Size tasks with a quick model call (${SIZER_NAME[summary.on && summary.sizer !== null ? summary.sizer : summary.available]})`,
      state: summary.on ? " · on" : " · off",
      lead: summary.byEnv
        ? "Off: TOOLROLL_NO_TASK_CLASSIFIER is set on this computer, so no model call happens before you approve; uncertain tasks get a plan first."
        : summary.on
          ? `On: before you approve, a quick call to ${SIZER_SHORT[summary.sizer!]} sizes each new task, and the plan names it.`
          : summary.moved && summary.sizer !== null
            ? `Off: you turned it on for ${SIZER_SHORT[summary.sizer]}, but ${SIZER_SHORT[summary.available]} is the one available now, so nothing is sent. Turn it on again to choose it. Uncertain tasks get a plan first.`
            : TASK_SIZING_OFF_WORDS,
      items: summary.canSwitch && !summary.byEnv
        ? [{ type: "actions", actions: [{ label: summary.on ? "Turn off" : "Turn on", href: "/settings/change/task-sizing", sm: true }] }]
        : [],
    }),
    refusal: "An instance operator changes how tasks are sized.",
    renderChangeData: ({ declaration, summary, problem }) => {
      const home = sectionHref(declaration);
      const on = summary?.on === true;
      const choice = summary === null ? "claude" : on && summary.sizer !== null ? summary.sizer : summary.available;
      const title = `Size tasks with a quick model call (${SIZER_NAME[choice]})`;
      if (summary === null || summary.byEnv) {
        return { group: "general", title, sectionId: "task-sizing", backHref: home, paragraphs: ["TOOLROLL_NO_TASK_CLASSIFIER is set on this computer, so task sizing stays off."], cancelHref: home, cancelLabel: "Back to General" };
      }
      const desc = on
        ? `Turn it off. ${TASK_SIZING_OFF_WORDS}`
        : choice === "jev"
          ? "Turn it on. Before you approve, each new task's words go to Jev through your OpenRouter key (your credit) to size it: small ones build at once on a fast model, risky ones plan first, and the plan names the model that sized it. Only Jev is asked; if the key goes, sizing turns itself off."
          : "Turn it on. Before you approve, a quick call to Claude Haiku on your own plan sizes each new task: small ones build at once on a fast model, risky ones plan first, and the plan names the model that sized it. Only Claude is asked; if an OpenRouter key is saved later, sizing turns itself off until you choose again.";
      return {
        group: "general",
        title,
        sectionId: "task-sizing",
        backHref: home,
        problem,
        paragraphs: [desc],
        form: {
          id: "task-sizing-form",
          proof: "task-sizing",
          action: "/settings/task-sizing",
          native: true,
          save: { label: on ? "Turn off" : "Turn on" },
          confirm: on ? "Turn off task sizing" : "Turn on task sizing",
          hidden: { enabled: on ? "off" : "on", sizer: choice },
          fields: [],
        },
        cancelHref: home,
      };
    },
  };
}

/** Settings → General's interactive agent threads, what they are and their limits, in one line. */
export const FLEXIBLE_SETTING_WORDS = "Claude Code only for now. Runs inside Toolroll's sandbox with your Claude sign-in relayed; Toolroll never gives the agent your key.";
type FlexibleSummary = { on: boolean; canSwitch: boolean };
/** Interactive agent threads (beta): on or off in one line with what they are; an instance operator turns them on or
 * off on its change document (a step-up). */
function flexibleSection(deps: GeneralDeps): SectionImpl<FlexibleSummary> {
  return {
    loadSummary: ctx => ({ on: deps.flexible().on, canSwitch: ctx.can["switch"] === true }),
    renderBlock: ({ summary }) => ({
      id: "flexible",
      title: "Interactive agent threads (beta)",
      state: summary.on ? " · on" : " · off",
      lead: `${summary.on ? "On" : "Off"}. ${FLEXIBLE_SETTING_WORDS}`,
      items: summary.canSwitch
        ? [{ type: "actions", actions: [{ label: summary.on ? "Turn off" : "Turn on", href: "/settings/change/flexible", sm: true }] }]
        : [],
    }),
    refusal: "An instance operator turns interactive agent threads on or off.",
    renderChangeData: ({ declaration, summary, problem }) => {
      const home = sectionHref(declaration);
      const on = summary?.on === true;
      const title = "Interactive agent threads (beta)";
      if (!on && deps.passwordFree()) {
        return { group: "general", title, sectionId: "flexible", backHref: home, notes: ["This needs a Toolroll password, and you haven't set one. Run toolroll password set in a terminal, then sign in here with it."], cancelHref: home, cancelLabel: "Back" };
      }
      return {
        group: "general",
        title,
        sectionId: "flexible",
        backHref: home,
        problem,
        paragraphs: [
          on
            ? "Turn them off. No new thread or turn starts, and any thread running now is stopped."
            : `Turn them on. Press T in the workbench to work with Claude Code in a thread. ${FLEXIBLE_SETTING_WORDS} Each project still needs its own Flexible terms, and each thread shows its terms before it starts.`,
        ],
        form: {
          id: "flexible-form",
          proof: on ? "flexible-switch" : "flexible-switch-on",
          action: "/settings/flexible",
          native: true,
          save: { label: on ? "Turn off" : "Turn on" },
          confirm: on ? "Turn off interactive agent threads" : "Turn on interactive agent threads",
          hidden: { enabled: on ? "off" : "on" },
          fields: [],
        },
        cancelHref: home,
      };
    },
  };
}

type SignInSummary = { status: SignInStatus; threadsOn: boolean; canSave: boolean; canCheck: boolean; canRemove: boolean; passwordFree: boolean };
/** Your Claude sign-in for threads (flexible-sign-in.ts): each person's own, never shared and never shown. The record
 * only (saved when, what the last check found, or that Claude didn't accept it); Add or Replace, Check again and Remove
 * each on their own change document. */
function flexibleSignInSection(deps: GeneralDeps): SectionImpl<SignInSummary> {
  const title = "Your Claude sign-in for threads";
  return {
    loadSummary: ctx => ({ status: deps.flexibleSignIn(ctx.person.name), threadsOn: deps.flexible().on, canSave: ctx.can["save"] === true, canCheck: ctx.can["check"] === true,
      canRemove: ctx.can["remove"] === true, passwordFree: deps.passwordFree() }),
    renderBlock: ({ summary }) => {
      const status = summary.status;
      const lead = status.state === "none"
        ? "None. Threads use your own Claude sign-in: run claude setup-token in a terminal, then add the token here. It powers only threads you start."
        : status.state === "refused"
          ? "Claude didn't accept it. Run claude setup-token again and replace it."
          : `Saved ${status.savedAt.slice(0, 10)}. ${signInCheckWords(statusCheck(status))} It powers only threads you start; a password reset ends it.`;
      const actions: Array<{ label: string; href: string; variant?: "primary" | "outline" | "ghost"; sm?: boolean }> = [];
      if (summary.canSave) actions.push({ label: status.state === "none" ? "Add" : "Replace", href: "/settings/change/flexible-sign-in", sm: true });
      if (status.state !== "none" && summary.canCheck) actions.push({ label: "Check again", href: "/settings/change/flexible-sign-in-check", variant: "ghost", sm: true });
      if (status.state !== "none" && summary.canRemove) actions.push({ label: "Remove", href: "/settings/change/flexible-sign-in-clear", variant: "ghost", sm: true });
      return {
        id: "flexible-sign-in",
        title,
        state: status.state === "none" ? " · none" : status.state === "refused" ? " · not accepted" : " · saved",
        lead,
        items: [
          ...(summary.threadsOn ? [] : [{ type: "info" as const, text: "Interactive agent threads are off. An instance operator turns them on above." }]),
          ...(actions.length > 0 ? [{ type: "actions" as const, actions }] : []),
        ],
      };
    },
    refusal: "Only you change your own Claude sign-in for threads.",
    renderChangeData: ({ declaration, summary, problem, document }) => {
      const home = sectionHref(declaration);
      const status = summary?.status ?? { state: "none" as const };
      if (document === "flexible-sign-in-clear") {
        if (status.state === "none") {
          return { group: "general", title: "Remove your Claude sign-in", sectionId: "flexible-sign-in-clear", backHref: home, paragraphs: ["You have no Claude sign-in for threads saved."] };
        }
        return {
          group: "general",
          title: "Remove your Claude sign-in",
          sectionId: "flexible-sign-in-clear",
          backHref: home,
          problem,
          paragraphs: ["Your threads can't reach Claude until you add one again. The token still works at Claude until you revoke it in your Claude account."],
          form: { id: "flexible-sign-in-clear-form", proof: "flexible-sign-in-clear", action: "/settings/flexible-sign-in-clear", native: true, save: { label: "Remove", variant: "danger" }, confirm: "Remove your Claude sign-in for threads", fields: [] },
          cancelHref: home,
        };
      }
      if (document === "flexible-sign-in-check") {
        if (status.state === "none") {
          return { group: "general", title: "Check your Claude sign-in", sectionId: "flexible-sign-in-check", backHref: home, paragraphs: ["You have no Claude sign-in for threads saved."] };
        }
        return {
          group: "general",
          title: "Check your Claude sign-in",
          sectionId: "flexible-sign-in-check",
          backHref: home,
          problem,
          paragraphs: ["Toolroll asks Claude to count the tokens of one word with your sign-in. It's only a check: it changes nothing, and it never clears a sign-in Claude didn't accept."],
          form: { id: "flexible-sign-in-check-form", proof: "flexible-sign-in-check", action: "/settings/flexible-sign-in-check", native: true, save: { label: "Check again" }, confirm: "Check your Claude sign-in for threads", fields: [] },
          cancelHref: home,
        };
      }
      const heading = status.state === "none" ? "Add your Claude sign-in" : "Replace your Claude sign-in";
      if (summary?.passwordFree === true) {
        return { group: "general", title: heading, sectionId: "flexible-sign-in", backHref: home, notes: ["This needs a Toolroll password, and you haven't set one. Run toolroll password set in a terminal, then sign in here with it."], cancelHref: home, cancelLabel: "Back" };
      }
      return {
        group: "general",
        title: heading,
        sectionId: "flexible-sign-in",
        backHref: home,
        problem,
        paragraphs: ["Threads you start run on your own Claude plan, through this sign-in. Toolroll keeps it for you alone and never shows it again."],
        form: {
          id: "flexible-sign-in-form",
          proof: "flexible-sign-in",
          action: "/settings/flexible-sign-in",
          native: true,
          save: { label: "Save" },
          confirm: heading,
          fields: [
            { kind: "secret", id: "flexible-sign-in-token", name: "token", label: "Your Claude sign-in", required: true, hint: "In a terminal, run claude setup-token, finish signing in, and paste the token it prints." },
          ],
        },
        cancelHref: home,
      };
    },
  };
}

/** General's sections, by id (settings-section-table.ts says who sees each). */
export function generalSections(deps: GeneralDeps): SectionImpls {
  return {
    appearance: appearanceSection(),
    "this-browser": thisBrowserSection(),
    "your-password": yourPasswordSection(deps),
    version: versionSection(deps),
    "install-mode": installModeSection(deps),
    "owner-mode": ownerModeSection(deps),
    "task-sizing": taskSizingSection(deps),
    flexible: flexibleSection(deps),
    "flexible-sign-in": flexibleSignInSection(deps),
    advanced: advancedSection(),
    "local-mode": localModeSection(deps),
  } as unknown as SectionImpls;
}
