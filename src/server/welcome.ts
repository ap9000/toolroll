/**
 * The first run's own page, /welcome (DESIGN.md): three steps to a first result, Agent · Project · First task,
 * told by first-run.ts's one model (welcomeModel) from live facts on every render, never a stored cursor. The page
 * reads; its acts are the ones that already own each change: choosing the agent posts to Settings → Lead's own
 * turn-on (/settings/lead/on), a folder and GitHub link to Projects, and the sample project is made and added here
 * (POST /welcome/sample) the way Projects adds a folder (project-admission.ts). A first task's starter only drafts its
 * words into New task's box: nothing is filed until the person sends it. Once the first result has arrived (or for a
 * project-limited account, or in the demo) the address leads Home.
 */
import { resolvePhaseAgent } from "../agentconfig.js";
import { CONSOLE_FORMS, readForm } from "../contracts/console-api.js";
import { builderReadyFor, firstRunBuilderRepo } from "../dispatch.js";
import { firstTaskSuggestions, leadAgentOf, SAMPLE_FIRST_TASKS, SAMPLE_PROJECT_NAME, welcomeModel, withBuilderStep } from "../first-run.js";
import { html } from "../html.js";
import { START_BUILDER_HREF } from "../needs-you.js";
import { addSampleProject } from "../sample-project.js";
import { firstTaskRouted } from "../welcome-facts.js";
import { resolveCeiling } from "../project.js";
import { readProjectRegistryNow, type ProjectRegistry } from "../repos.js";
import { refuse } from "./refuse.js";
import type { HandlerContext } from "./handler-context.js";
import { handlersOf } from "./handler-registry.js";
import { gallery, savedAppearance } from "../appearance.js";
import { requestContext } from "./request-context.js";
import { redirect } from "./http.js";
import { rereadBrowser } from "./live.js";
import type { ServerRuntime } from "./runtime.js";
import type { Who } from "./session.js";
import { NO_AGENT_YET } from "../agent-detect.js";
import type { Store } from "../store.js";

/** Why the sample project wasn't added, as a fixed key in the address (never words from it). */
const SAMPLE_PROBLEMS = {
  "no-root": "There's no project folder to put the sample in. Add a folder instead.",
  exists: `A folder named ${SAMPLE_PROJECT_NAME} is already there and wasn't made here, so nothing was changed.`,
  failed: "The sample project couldn't be made. Nothing was added. Try again, or add a folder instead.",
  "not-added": "The sample project was made but couldn't be added. Try again, or add it from Projects.",
  incomplete: "The sample project wasn't added, and its line in the project list couldn't be taken back. Remove it in Projects, then try again.",
} as const;
export type SampleProblem = keyof typeof SAMPLE_PROBLEMS;
const isSampleProblem = (value: string | null): value is SampleProblem => value !== null && Object.hasOwn(SAMPLE_PROBLEMS, value);

const PROJECTS_SHOWN = 3;

/** How much of this computer's agent inventory a caller sees: each agent (an instance operator's own session), only
 * who the first task goes to (another person's session), or nothing (a token, or anything that isn't a person's
 * session). The one policy /welcome and the engine's agents read share. */
export type AgentInventory = "full" | "summary" | "none";
export function agentInventoryOf(who: Who, store: Pick<Store, "isInstanceOperator">): AgentInventory {
  if (who.via !== "cookie") return "none";
  return store.isInstanceOperator(who.name) ? "full" : "summary";
}


export function welcomeViewData(
  model: ReturnType<typeof welcomeModel>,
  options: {
    inventory: AgentInventory;
    canAdd: boolean;
    problem?: SampleProblem | null;
    startBuilderHref?: string;
  },
) {
  const { inventory, canAdd, problem = null, startBuilderHref = START_BUILDER_HREF } = options;
  const blind = inventory === "none";
  const lead = !blind || model.next !== "agent" ? model.next : !model.project.done ? "project" : !model.task.done ? "task" : null;
  const left = blind ? [false, model.project.done, model.task.done].filter(done => !done).length : model.left;
  return {
    kind: "welcome" as const,
    left,
    lead,
    inventory,
    canAdd,
    startBuilderHref,
    agent: {
      done: blind ? false : model.agent.done,
      checking: model.agent.checking,
      buildsWith: model.agent.buildsWith,
      firstTask: model.agent.firstTask,
      noAgentYet: NO_AGENT_YET,
      agents: model.agent.agents.map(one => ({ id: one.id, name: one.name, state: one.state, command: one.command, inUse: one.inUse, canUse: one.canUse })),
      others: model.agent.others.map(one => ({ id: one.id, name: one.name, state: one.state, signIn: one.signIn, next: one.next, inUse: one.inUse })),
    },
    project: {
      done: model.project.done,
      notTakingWork: model.project.notTakingWork,
      totalCount: model.project.projects.length,
      listed: model.project.projects.slice(0, PROJECTS_SHOWN).map(one => ({ name: one.name, path: one.path })),
      moreCount: Math.max(0, model.project.projects.length - PROJECTS_SHOWN),
      samplePath: model.project.sample,
      problemWords: problem === null ? null : SAMPLE_PROBLEMS[problem],
    },
    task: {
      done: model.task.done,
      open: model.task.open,
      waitsForAgent: !blind && model.task.done && !model.agent.done && !model.agent.checking,
      starters: model.task.starters.map(one => ({ label: one.label, href: one.href })),
    },
  };
}

export function createWelcomeHandlers(runtime: ServerRuntime) {
  const { store, sendScreen, chromeFor, firstRunStepsNow, managedRepos, visible, liveCeiling, identities, deletedRepos, options, sessions } = runtime;

  async function showWelcome(ctx: HandlerContext): Promise<void> {
    const { who, response, now, project, url } = ctx;
    const steps = withBuilderStep(firstRunStepsNow(now), builderReadyFor(store, firstRunBuilderRepo(store, project, visible, managedRepos()), now));
    // The first run is over (a first result, a project-limited account, the demo): the address leads Home.
    if (steps === null) return redirect(response, "/");
    // The projects the sidebar lists (a sample added here included).
    const chrome = chromeFor(project, "work");
    const projects = (chrome.projects ?? []).map(one => ({ name: one.name, path: one.path }));
    const repo = project ?? projects[0]?.path ?? null;
    const root = liveCeiling().roots[0] ?? null;
    const sample = root === null ? null : `${root.replace(/\/+$/, "")}/${SAMPLE_PROJECT_NAME}`;
    const starters = repo === null ? [] : repo === sample ? SAMPLE_FIRST_TASKS : runtime.firstTasks.get(repo)?.found ?? firstTaskSuggestions({ issues: [], todos: [] });
    const states = runtime.localSignIn?.states ?? null;
    const build = resolvePhaseAgent(store, "build", repo, {});
    const approver = who.via === "cookie" && who.role === "approver";
    const routed = firstTaskRouted(store, repo);
    const model = welcomeModel({
      agents: { claude: states?.claude ?? null, codex: states?.codex ?? null },
      // Every other agent the last detection found on this computer (agent-detect.ts), and who the first task goes to.
      others: runtime.localAgents?.agents ?? null, routed,
      inUse: leadAgentOf(store.getChatConfig()?.provider),
      buildsOn: build.ok ? build.spec.provider : null,
      canChoose: approver,
      projects, projectRoot: root,
      ready: steps.find(one => one.key === "builder")?.done ?? false,
      hasTask: steps.find(one => one.key === "task")?.done ?? false,
      starters, platform: options.platform ?? process.platform,
    });
    const asked = url.searchParams.get("sample");
    const problem = isSampleProblem(asked) ? asked : null;
    const inventory = agentInventoryOf(who, store);
    return sendScreen(response, 200, {
      title: "Welcome",
      body: html``,
      chrome,
      workspace: {
        view: { ...welcomeViewData(model, {
          inventory,
          canAdd: approver && !store.isDemo(),
          problem,
          startBuilderHref: START_BUILDER_HREF,
        }), ...(approver && model.agent.done && model.project.done && !savedAppearance(store, who.name)
          ? url.searchParams.get("look") === "later" ? { deferredLook: true } : { gallery: gallery(requestContext.getStore()?.appearance) } : {}) },
      },
    });
  }

  /** Try a sample project: made in the project folder (or found again when it is ours), then added the way Projects
   * adds a folder, and opened (sample-project.ts addSampleProject, the one operation every surface uses). A refusal
   * comes back to the welcome as a fixed key. */
  async function addSample(ctx: HandlerContext): Promise<void> {
    const { who, response, now, posted, request } = ctx;
    readForm(posted, CONSOLE_FORMS.welcomeSample);
    if (who.via !== "cookie") return refuse(response, who, 403, "adding a project is a browser session's act");
    if (store.isDemo()) return refuse(response, who, 403, "the sandbox never makes projects");
    const back = (problem: SampleProblem): void => redirect(response, `/welcome?sample=${problem}#welcome-project`);
    // This browser session, still saved, still an approver of the same generation: asked before anything is made, after
    // each wait, and inside the admission's own writes (a local owner's chain is re-proved by every write as well).
    const stands = (): boolean => { const again = rereadBrowser(runtime, request, who); return again !== null && again.role === "approver" && !store.isDemo(); };
    // What this console serves. An `up` console (it serves the registry's admitted set) decides on the registry as it is
    // now — under its lock when given it — so a projects folder taken out of the registry is no longer served for this;
    // a flag-only `serve` has no registry folders and keeps its own --project-root ceiling.
    const registryPath = options.registryPath ?? null;
    const registryBacked = registryPath !== null && options.admittedRepos !== undefined;
    const ceiling = (registry?: ProjectRegistry) => {
      const live = liveCeiling();
      if (!registryBacked) return live;
      const read = registry ?? readProjectRegistryNow(registryPath);
      const current = "error" in read ? [] : resolveCeiling([], read.roots).ceiling.roots;
      return { ...live, roots: live.roots.filter(root => current.includes(root)) };
    };
    const added = await addSampleProject({
      store, registryFile: registryPath, ceiling, now, visible,
      authority: { actor: { label: who.name, origin: "console" }, stands },
      resolveFolder: identities.resolveNow, generation: () => identities.generation(),
    });
    if (!added.ok) {
      if (added.reason === "refused") return refuse(response, who, 403, "your access changed while the sample was being added");
      return back(added.reason);
    }
    deletedRepos.delete(added.repo);
    who.session.project = added.repo;
    who.session.projectRevision++;
    sessions.persist(who.session);
    return redirect(response, "/welcome");
  }

  return { registrations: handlersOf("tasks", { welcome: showWelcome, "welcome.sample": addSample }) };
}
