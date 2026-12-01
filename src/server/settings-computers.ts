/**
 * Settings → Computers (the eight settings plan v2, slice F2): connect a builder (what /start-builder showed), every
 * computer that builds and one computer's details (what /fleet and the computers on Agents showed), and the two change
 * documents: register a computer (a credential proof, its token shown once on the answer) and retire one (a step-up).
 *
 * Sections are admitted by settings-sections.ts before any loader here runs; what each person may change only decides
 * which controls are drawn. Every form posts to its existing route (POST /fleet/runner/register, /fleet/runner/retire,
 * /queue/move, /queue/note), which proves the act again.
 */
import type {
  SettingsBlockItem,
  SettingsSectionBlock,
} from "../browser/views/settings-types.js";
import type { BrowserComputer, BrowserComputers } from "../browser-workspace.js";
import { plural, RESOURCE } from "../design/kit.js";
import { START_BUILDER_COMMAND } from "../needs-you.js";
import { changeDocumentOf, changeHref, sectionHref } from "./settings-section-table.js";
import type { SectionImpl, SectionImpls } from "./settings-sections.js";

/** What Computers' sections read, none of it from the request. */
export type ComputersDeps = {
  /** Every computer that builds, its claims filtered to what this person may see; `manage` draws the controls. */
  readonly computers: (now: Date, manage: boolean) => BrowserComputers;
  /** Whether a live builder may build in this project now (for that task's reserved computer, when it has one). */
  readonly connected: (repo: string, now: Date, runner: string | null) => boolean;
  readonly projectName: (repo: string) => string;
  /** A one-use form token for registering a computer, bound to this person. */
  readonly registerNonce: (name: string) => string;
  /** "3 minutes ago", for a saved time. */
  readonly ago: (iso: string, now: Date) => string;
};

/** The page's own keys, resolved and admitted by its handler before any section loads. */
export type ComputersSubject = {
  /** ?task=: that task's own saved project (and the computer reserved for it), never the open one. */
  readonly task: { readonly id: string; readonly repo: string; readonly runner: string | null } | null;
  /** ?computer=: the computer whose details (or retire document) were asked for. */
  readonly computer: string | null;
  /** A change document's safe drafts after a refusal (never a password). */
  readonly drafts: Readonly<Record<string, string>>;
};

const AREA = "/settings/computers";
/** What a register nonce is for (mintApprovalNonce's purpose): one register form, one post. */
export const RUNNER_REGISTER = "runner-register";
/** Why a computer is in the state it is, in one line (as Agents said it). */
function lineOf(one: BrowserComputer, now: Date, ago: ComputersDeps["ago"]): string {
  const reserved = one.reserved.length > 0 ? ` · ${one.reserved.length} reserved` : "";
  if (one.retired) return `Retired${reserved}`;
  if (one.state === "offline") return `Stopped answering ${ago(one.heardAt, now)}${reserved}`;
  const busy = one.building.length + one.hidden;
  if (one.state === "building") return `${busy} of ${one.capacity} building · heard ${ago(one.heardAt, now)}${reserved}`;
  return `Free · ${plural(one.capacity, "slot", "slots")} · heard ${ago(one.heardAt, now)}${reserved}`;
}

type StartSummary = { project: string | null; connected: boolean | null; whole: boolean; register: boolean };
function startSection(deps: ComputersDeps, subject: ComputersSubject): SectionImpl<StartSummary> {
  return {
    loadSummary: ctx => {
      // A task's own project when the link names one (its handler proved the person may see it), else the open project.
      const task = subject.task;
      const repo = task?.repo ?? ctx.project;
      return { project: repo === null ? null : deps.projectName(repo), connected: repo === null ? null : deps.connected(repo, ctx.now, task?.runner ?? null),
        whole: !ctx.person.restricted, register: ctx.can["register"] === true };
    },
    renderBlock: ({ declaration, summary }) => {
      const where = summary.project === null ? "" : ` to ${summary.project}`;
      const project = summary.project ?? "";
      const register = changeDocumentOf("register-computer");
      const items: SettingsBlockItem[] = [];
      if (summary.connected !== null) {
        items.push({
          type: "paragraph",
          text: summary.connected
            ? `A builder is connected${where}. Approved tasks there start on their own.`
            : `No builder is connected${where}. Tasks wait until one is.`,
          parts: summary.connected
            ? [
                ...(summary.project === null
                  ? [{ text: "A builder is connected" }]
                  : [{ text: "A builder is connected to " }, { text: project, bold: true }]),
                { text: ". Approved tasks there start on their own." },
              ]
            : [
                { text: "No builder is connected", bold: true },
                ...(summary.project === null ? [] : [{ text: " to " }, { text: project, bold: true }]),
                { text: ". Tasks wait until one is." },
              ],
        });
      }
      items.push({
        type: "note",
        text: `On the computer where ${summary.project ?? "the project"} lives, open the project's folder in a terminal and run:`,
        code: START_BUILDER_COMMAND,
      });
      items.push({
        type: "note",
        text: summary.whole
          ? "Keep it running. Approved tasks start on their own. The console alone (toolroll serve) doesn't build."
          : "Starting a builder takes someone who manages this Toolroll. Ask them to run it there; your tasks start on their own once it connects.",
      });
      if (summary.register && register !== undefined) {
        items.push({
          type: "actions",
          actions: [{ label: "Register a computer", href: changeHref(register), sm: true }],
        });
      }
      return { id: "start", title: declaration.title, items };
    },
    refusal: "An approver with access to the whole installation registers computers, from a browser.",
    renderChangeData: ({ ctx, problem }) => {
      const title = "Register a computer";
      const back = sectionHref({ id: "start", area: "computers" });
      const drafts = subject.drafts;
      const capacity = /^(1|2|3|4|6|8)$/.test(drafts["capacity"] ?? "") ? drafts["capacity"]! : "1";
      return {
        group: "computers",
        title,
        sectionId: "register-computer",
        backHref: back,
        problem,
        paragraphs: [
          `Registering makes a token that lets the computer take work. It is shown once, on the next page; only its hash is kept. Most computers don't need this: ${START_BUILDER_COMMAND} registers the computer it runs on.`,
        ],
        form: {
          id: "register-form",
          proof: "runner-register",
          action: "/fleet/runner/register",
          native: true,
          hidden: { nonce: deps.registerNonce(ctx.person.name) },
          save: { label: "Register computer" },
          fields: [
            {
              kind: "input",
              id: "register-name",
              name: "name",
              label: "Computer name",
              value: drafts["name"] ?? "",
              hint: "One short line, like the computer's own name.",
              required: true,
            },
            {
              kind: "select",
              id: "register-capacity",
              name: "capacity",
              label: "Tasks at a time",
              current: capacity,
              items: ["1", "2", "3", "4", "6", "8"].map(v => [v, v] as const),
            },
          ],
        },
        cancelHref: back,
      };
    },
  };
}

type BuildersSummary = BrowserComputers;
type BuildersDetail = { one: BrowserComputer } | { missing: string };
function buildersSection(deps: ComputersDeps, subject: ComputersSubject): SectionImpl<BuildersSummary, BuildersDetail | null> {
  const detailOf = (computers: BrowserComputers, name: string | null): BuildersDetail | null =>
    name === null ? null : ((one: BrowserComputer | undefined) => one === undefined ? { missing: name } : { one })(computers.list.find(each => each.name === name));
  return {
    loadSummary: ctx => deps.computers(ctx.now, ctx.can["manage"] === true),
    // One computer's details: its reserved work and note (already in the list this person may see).
    loadDetail: ctx => detailOf(deps.computers(ctx.now, ctx.can["manage"] === true), subject.computer),
    renderBlock: ({ declaration, ctx, summary, detail }): SettingsSectionBlock => {
      const retire = changeDocumentOf("retire-computer");
      const items: SettingsBlockItem[] = [
        {
          type: "records",
          emptyText: "No computer is building yet. Approved tasks wait until one is connected (above).",
          records: summary.list.map(one => ({
            title: one.name,
            sub: `${one.host} · ${lineOf(one, ctx.now, deps.ago)}`,
            badge: one.retired ? "Retired" : RESOURCE[one.state].word,
            badgeTone: one.retired ? "neutral" : one.state === "offline" ? "bad" : "ok",
            links: [
              ...(detail !== null && "one" in detail && detail.one.name === one.name
                ? (retire && summary.manage && !one.retired
                    ? [{ label: `Retire ${one.name}`, href: changeHref(retire, null, { computer: one.name }), variant: "danger" as const }]
                    : [])
                : [{ label: "Details", href: `${sectionHref(declaration, { open: true, extra: { computer: one.name } })}#builders`, variant: "ghost" as const }]),
            ],
          })),
        },
      ];
      if (detail !== null && "one" in detail) {
        const one = detail.one;
        items.push({
          type: "facts",
          rows: [
            { label: "Computer", value: one.host },
            { label: "Takes work from", value: one.projects.length > 0 ? one.projects.join(", ") : "No projects yet" },
            { label: "Building now", value: one.building.length === 0 && one.hidden === 0 ? "Nothing" : one.building.map(b => b.title).join(", ") },
            { label: "At a time", value: plural(one.capacity, "task", "tasks") },
            { label: "Last heard", value: deps.ago(one.heardAt, ctx.now) },
            { label: "Registered", value: deps.ago(one.registeredAt, ctx.now) },
            ...(!summary.manage && one.note !== null ? [{ label: "Note", value: one.note }] : []),
          ],
        });
        if (summary.manage && !one.retired) {
          items.push({
            type: "form",
            form: {
              action: "/queue/note",
              hidden: { runner: one.name, from: "fleet" },
              save: { label: "Save note", sm: true },
              fields: [
                {
                  kind: "input",
                  id: `note-${one.name}`,
                  name: "note",
                  label: "Note on its queue",
                  hint: "What it is working through, for whoever looks next.",
                  value: one.note ?? "",
                },
              ],
            },
          });
        }
      }
      if (detail !== null && "missing" in detail) {
        items.push({ type: "notice", text: `There's no computer named ${detail.missing}.` });
      }
      if (summary.shared > 0) {
        items.push({ type: "note", text: `${plural(summary.shared, "task waits", "tasks wait")} in the shared queue for any free computer.` });
      }
      return {
        id: "builders",
        title: declaration.title,
        ...(summary.list.length > 0 ? { state: ` · ${summary.list.length}` } : {}),
        items,
      };
    },
    refusal: "An approver with access to the whole installation retires computers, from a browser.",
    renderChangeData: ({ ctx, problem }) => {
      const back = sectionHref({ id: "builders", area: "computers" });
      const name = subject.computer;
      const one = name === null ? undefined : deps.computers(ctx.now, true).list.find(each => each.name === name);
      const title = one === undefined ? "Retire a computer" : `Retire ${one.name}`;
      if (one === undefined || one.retired) {
        return {
          group: "computers",
          title,
          sectionId: "retire-computer",
          backHref: back,
          paragraphs: [one === undefined ? "There's no computer by that name to retire." : `${one.name} is already retired.`],
          cancelHref: back,
          cancelLabel: "Back to Computers",
        };
      }
      return {
        group: "computers",
        title,
        sectionId: "retire-computer",
        backHref: back,
        problem,
        paragraphs: [`${one.name} stops taking work. Tasks reserved for it wait until you move them. To use it again, register the name again.`],
        facts: [
          { label: "Computer", value: one.host },
          { label: "Status", value: lineOf(one, ctx.now, deps.ago) },
          { label: "Reserved for it", value: one.reserved.length === 0 ? "Nothing" : plural(one.reserved.length, "task", "tasks") },
        ],
        form: {
          id: "retire-form",
          proof: "runner-retire",
          action: "/fleet/runner/retire",
          native: true,
          save: { label: "Retire computer" },
          hidden: { name: one.name },
          fields: [],
        },
        cancelHref: `${sectionHref({ id: "builders", area: "computers" }, { open: true, extra: { computer: one.name } })}#builders`,
      };
    },
  };
}

/** Computers' sections, by id (settings-section-table.ts says who sees each), made per request: `subject` is that page's own resolved keys. */
export function computersSections(deps: ComputersDeps, subject: ComputersSubject): SectionImpls {
  return { start: startSection(deps, subject), builders: buildersSection(deps, subject) } as unknown as SectionImpls;
}

export { AREA as COMPUTERS_PATH };
