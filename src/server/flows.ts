import { liveSteps, stepMatches } from "../workflow-steps-live.js";
import { renewFlowAccess } from "../flow-access.js";
import { seesFlow } from "../flow-visible.js";
import { handlersOf } from './handler-registry.js';
/** flows handlers, moved without changing their route bodies. */
import { createHash } from "node:crypto";
import { type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  BrowserFlowImportView,
  BrowserFlowsListView,
  BrowserGalleryUseView,
  BrowserKitView,
  BrowserNewFlowView,
  BrowserRecipeEditorView,
  BrowserRecipePreviewView,
  BrowserRecipeRunView,
  BrowserSubagentDetailView,
  BrowserSubagentsListView,
  FlowsListRow,
} from "../browser/views/extra-types.js";
import { resolveAgentAuthority } from "../agentconfig.js";
import { phoneFlowCard, phoneFlowCardWire } from "../companion/flow-card.js";
import { confirmWorkflow, previewWorkflow, workflowList, WorkflowFieldError } from "../workflow-start.js";
import { checkResponse, CONSOLE_FORMS, readForm } from "../contracts/console-api.js";
import { workflowTries } from "../workflow-try.js";
import { EditProblem, saveCanvas, saveWorkflowEdit, workflowEdit, workflowProject } from "../workflow-edit.js";
import { LIMITS } from "../decision.js";
import { run as execRun } from "../exec.js";
import { setFlowSecret } from "../flow-actions.js";
import { asksAgain, ownWords } from "../flow-approved.js";
import { addCardToFlow, advanceFlows, cancelFlowCard, decideFlowCard, flowDefinitionOf, moveCardInFlow } from "../flow-engine.js";
import { starterOf, startersFor } from "../flow-starters.js";
import { BLANK, GALLERY, GALLERY_GROUPS, galleryAdmitsAnyone, galleryDefaults, galleryDiagram, galleryTemplateOf, galleryToolsOf, OUTDATED_COMMANDS, previewGallery, SEND_RESULT, sendsAlready, useGalleryTemplate, type GalleryAnswers, type GalleryPreview, type GalleryTemplate, type GalleryTool } from "../flow-gallery.js";
import { flowInsights } from "../flow-insights.js";
import { assignFlowCard, commentOnFlowCard, watchFlowCard } from "../flow-people.js";
import { saveScript } from "../flow-scripts.js";
import { describeSchedule, parseSchedule, scheduleFields } from "../flow-schedule.js";
import { chooseFlowCard } from "../flow-send.js";
import { exportFlow, fetchFlowFile, FLOW_FILE_MAX_BYTES, FlowFileError, importFlow, parseFlowFile, planFlowImport, type FlowFile, type FlowImportPlan } from "../flow-share.js";
import { addFlowTriggerTo, checkFlowTriggerNow, pressFlowButton, removeFlowTrigger, removeLinearKey, setFlowTriggerOn, renewFlowHook, saveHooksBase, saveLinearKey, saveSigningSecret, setUpFlowHook, changeFlowHookSender, setFlowHookScope, shareFlowButton, stopSharingFlowButton, rawTakesDeliveries, rawAdmitsAnyone } from "../flow-triggers.js";
import { listAvailableSkills } from "../builtin-skills.js";
import { applySkillStepAction, readSkillStepSession, SkillStepError } from "../skill-step-runtime.js";
import { legacyWorkflowPresets, newTaskWorkflows } from "../new-task-workflows.js";
import { flowView } from "../flow-view-data.js";
import { automationFacts, automationsOf, type AutomationGroup } from "../flow-view-data.js";
import { checkEngineResponse, ENGINE_API_VERSION } from "../contracts/engine-api.js";
import { localActNow, localOwnerRefusal, type LocalOwnerAct } from "../local-owner.js";
import { choiceTargets, FLOW_TEMPLATES, type FlowDefinition, type FlowStage } from "../flows.js";
import { revokeFlowBrowser, signFlowBrowser } from "../flow-browser.js";
import { prepareUnattendedCandidates, parseUnattendedAsk, revokeUnattended, signUnattended, untilWords } from "../flow-unattended.js";
import { keyStatus } from "../keys.js";
import { addKitGithubTrigger, addKitSample, kitChecklist, kitInstalled, kitOf, KITS, setUpKit, type Kit } from "../kits.js";
import { agoWords } from "../lead-voice.js";
import { connectionsOf } from "../mcp-connect.js";
import { authorizedProject, projectName } from "../project.js";
import { projectToolsOf } from "../project-tools.js";
import { copySource, editedSource } from "../recipe-origin.js";
import { createWorkflowPreview, exportRecipe, findRecipe, importRecipe, launchWorkflow, prepareRecipeRun, RECIPE_INPUT_LIMIT, RecipeError, recipeAnswersFromForm, recipeFromForm, recipeScheduleWords, saveWorkflowRecipe, starterRecipes, workflowPreview, workflowSteps, type Recipe, type WorkflowPreview } from "../recipes.js";
import { isAlive as runnerAlive } from "../runner.js";
import { ACCEPTANCE_LIMITS } from "../scope.js";
import type { FlowRow, Store, SubagentRow } from "../store.js";
import { createSubagentFrom, labelOf, nameOf, saveSoul, sendSubagentSummaries, setSubagentState, SUBAGENT_MODELS, subagentSettings, summaryOf, zonesOf } from "../subagent-admin.js";
import { addRoutine, deskOf, localZone, removeRoutine, routinesOf, runRoutine } from "../subagent-desk.js";
import { ACCEPT as ACCEPT_SUGGESTION, editMemory, forgetMemory, MEMORY_CHARS, searchMemories, tellSubagent } from "../subagent-memory.js";
import { callWords, defaultRule, grantTool, numberFields, receiptWords, revokeTool, rulesFromForm, setToolRules } from "../subagent-tools.js";
import { sendSubagentWeeklies, undoCall, weekOf, weekWords } from "../subagent-week.js";
import { answerSubagentQuestion } from "../subagent-work.js";
import { BLANK_SOUL, SUBAGENT_TEMPLATES } from "../subagents.js";
import { TASK_TEXT_LIMITS } from "../task-text.js";
import type { HandlerContext } from './handler-context.js';
import type { ServerRuntime } from './runtime.js';
import { requestContext } from "./request-context.js";
import { refuse } from "./refuse.js";
import { redirect, respond, SAFETY, taskHref } from "./http.js";
import { html } from "../html.js";
import { type Who } from "./session.js";
export function createFlowsHandlers(runtime: ServerRuntime) {
  const { identities, store, clock, sendScreen, chromeFor, consoleProjects, options, visible, liveCeiling, providerHome, toolHome, restricted, evidenceRoot, authenticateApprover, authenticateCredential, projectOf, unscopedMode, ceiling, authorizeMutation } = runtime;

  // ---- reads ---------------------------------------------------------------

  const stepSetup = () => ({ dir: options.configDir ?? null, sortReady: keyStatus("openrouter", providerHome).set });
  const tries = workflowTries({ store, clock, setup: stepSetup, phone: false });
  /** Known when the page opens, never after the work: only a full sign-in can save. */
  const editorAccess = (who: Who) => who.via === "cookie" && who.authority === "full" ? {} : { editReadOnly: "Sign in fully to save changes." };

  /** A gallery template's page (Flows → New → Use this): its questions, the preview of these answers, and Create. */
  function sendGalleryUse(response: ServerResponse, who: Who, template: NonNullable<ReturnType<typeof galleryTemplateOf>>, projects: readonly string[], repo: string, given: GalleryAnswers | null, name: string, notice: string | null, said: string | null = null): void {
    const answers = given ?? galleryDefaults(store, template, repo);
    let preview: GalleryPreview | null = null, problem = notice;
    try { preview = previewGallery(store, template, repo, answers, who.name, toolHome); }
    catch (error) { problem = error instanceof Error ? error.message : "That can't be made here."; }
    const diagram = preview?.built.definition ?? galleryDiagram(template);
    const tools = preview?.tools ?? galleryToolsOf(template, diagram, connectionsOf(store, repo, toolHome));
    const canAct = who.via === "cookie";
    const sensitive = (preview !== null && galleryAdmitsAnyone(template)) || (canAct && tools.some(t => t.state !== "connected" && t.state !== "taken"));
    return sendScreen(response, problem !== null && preview === null && notice !== null ? 400 : 200, {
      title: template.name,
      body: html``,
      chrome: chromeFor(repo, "flows"),
      ...(sensitive ? { sensitive: true } : {}),
      workspace: {
        view: galleryUseViewData({ template, projects, repo, answers, name, preview, problem, diagram, tools, said, canAct }),
      },
    });
  }
  // ---- path parameters and shared lookups ------------------------------------

  /** One segment of the path the route's pattern admitted ("/flows/1/cards/2/move" → 2 is "1", 4 is "2"). */
  const pathPart = (url: URL, index: number): string => url.pathname.split("/")[index] ?? "";
  const projectFlow = (id: number) => {
    const flow = store.getFlow(id);
    return flow === null || flow.state !== "active" || !visible(flow.repo) ? null : flow;
  };
  /** A flow the caller may see: active, in a visible project, and theirs if it was drafted for one person. */
  const visibleFlow = (who: Who, id: number) => {
    const flow = projectFlow(id);
    return flow !== null && seesFlow(flow, who.name) ? flow : null;
  };
  /** A subagent the caller may see: not removed, in a visible project the account can access. */
  const visibleSubagent = (who: Who, id: number) => {
    const mate = store.getSubagent(id);
    return mate === null || mate.state === "removed" || !visible(mate.repo) || !store.accountCanAccess(who.name, mate.repo) ? null : mate;
  };
  const sendJson = (response: ServerResponse, status: number, payload: unknown) => respond(response, status, "application/json; charset=utf-8", JSON.stringify(payload));

  // ---- flows: reads ----------------------------------------------------------

  // Flows → New: describe it to the lead, or start from a template (with the kits, recipes and starter flows as groups).
  async function newFlowGallery(ctx: HandlerContext): Promise<void> {
    const { url, response, who, project } = ctx;
    const projects = consoleProjects();
    const approver = who.via === "cookie" && who.role === "approver";
    const canUse = approver && projects.length > 0;
    // Open a picker template without creating a workflow or joining a live room.
    const id = url.searchParams.get("edit");
    if (id !== null) {
      const person = who.via === "cookie" && runtime.leadPrincipal(who);
      const projectId = url.searchParams.get("project");
      const path = projects.find(p => workflowProject(p) === projectId);
      if (!person || !path || !id.startsWith("t-")) return refuse(response, who, 404, "Choose a template in one of your projects.", "/flows");
      let edit;
      try { edit = workflowEdit(store, person, workflowProject(path), id, false, stepSetup()); }
      catch { return refuse(response, who, 404, "Choose a template in one of your projects.", "/flows"); }
      const now = clock(), at = now.toISOString();
      const view = flowView(store, { id: 0, name: edit.name, owner: edit.owner, repo: path, state: "active", revision: edit.revision,
        createdBy: person.name, updatedBy: person.name, createdAt: at, updatedAt: at,
        definitionJson: JSON.stringify({ version: 1, start: edit.start, stages: edit.stages }) }, { name: person.name, approver: false }, null,
        { dir: options.configDir ?? null, repos: projects, sortReady: keyStatus("openrouter", providerHome).set, toolHome, now });
      view.workflowProject = edit.project;
      view.template = { id, starts: edit.starts };
      if (who.authority !== "full" || edit.readOnly) view.editReadOnly = edit.readOnly ?? "Sign in fully to save changes.";
      return sendScreen(response, 200, { title: edit.name, body: html``, chrome: chromeFor(path, "flows"), workspace: { view } });
    }
    // The chosen project, else the one being looked at, else the first: its tools are what each row says is connected.
    const asked = url.searchParams.get("repo");
    const repo = asked !== null && projects.includes(asked) ? asked : project !== null && projects.includes(project) ? project : projects[0] ?? null;
    // Describe what you want: the words go to the lead as a chat draft, which drafts the flow for the person to confirm.
    const described = url.searchParams.get("describe");
    let askError: string | null = null;
    if (described !== null && canUse) {
      const words = described.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "").trim();
      const named = projects.find(one => projectName(one) === url.searchParams.get("project")) ?? repo;
      if (words !== "") return redirect(response, `/chat?draft=${encodeURIComponent(`Make a workflow${named === null ? "" : ` in ${projectName(named)}`}: ${words}`.slice(0, 4000))}`);
      askError = "Describe what should happen first.";
    }
    const recipes = { project, revision: who.via === "cookie" ? who.session.projectRevision : 0 };
    const said = url.searchParams.get("said"), problem = url.searchParams.get("problem");
    const view = newFlowViewData({
      store,
      repo,
      projects: projects.map(path => ({ path, name: projectName(path) })),
      canUse,
      group: url.searchParams.get("group") ?? "all",
      connections: repo === null ? null : connectionsOf(store, repo, toolHome),
      ask: { value: described ?? "", error: askError },
      recipes,
      starters: repo === null ? null : (() => {
        const suggested = starterOf(url.searchParams.get("starter") ?? "")?.id ?? null;
        const rows = startersFor(store, repo).map(one => ({ id: one.id, name: one.name, summary: one.summary, onFlowId: one.on?.flow ?? null, blocked: one.blocked, does: [...one.does], never: one.never }));
        if (suggested !== null) rows.sort((a, b) => (a.id === suggested ? -1 : b.id === suggested ? 1 : 0));
        return { repo, projectName: projectName(repo), canSwitch: approver && !store.isDemo(), suggested, rows };
      })(),
      said: said === null ? null : said.slice(0, 400),
      problem: problem === null ? null : problem.slice(0, 400),
    });
    return sendScreen(response, 200, {
      title: "New workflow",
      body: html``,
      chrome: chromeFor(repo ?? project, "flows"),
      workspace: { view },
    });
  }

  async function galleryTemplatePage(ctx: HandlerContext): Promise<void> {
    const { url, who, response, project } = ctx;
    const template = galleryTemplateOf(pathPart(url, 3));
    const projects = consoleProjects();
    if (template === null) return refuse(response, who, 404, "There's no template by that name.", "/flows/new");
    // Not in the route table: an unknown template is a 404 for anyone first.
    if (who.via !== "cookie" || who.role !== "approver") return refuse(response, who, 403, "Sign in as an approver to create flows.", "/flows/new");
    if (projects.length === 0) return refuse(response, who, 409, "Add a project first.", "/projects");
    const asked = url.searchParams.get("repo");
    const repo = asked !== null && projects.includes(asked) ? asked : project !== null && projects.includes(project) ? project : projects[0]!;
    // Back from a Connect started on this page: how it went.
    const problem = url.searchParams.get("problem"), said = url.searchParams.get("said");
    return sendGalleryUse(response, who, template, projects, repo, null, template.name, problem === null ? null : problem.slice(0, 400), said === null ? null : said.slice(0, 400));
  }

  async function flowsPage(ctx: HandlerContext): Promise<void> {
    const { url, who, response, project } = ctx;
    const projects = consoleProjects();
    const picks = who.via === "cookie" && who.role === "approver", flows = picks ? [] : store.listFlows(projects);
    // The list opens on the open project, once that project is one it can read (a folder just opened isn't yet).
    const open = picks && project !== null && runtime.leadPrincipal(who)?.repos.includes(project) ? project : null;
    return sendScreen(response, 200, {
      title: "Workflows",
      body: html``,
      chrome: chromeFor(project, "flows"),
      workspace: {
        view: flowsListViewData(store, who.name, flows, projects, picks, url.searchParams.get("problem"), url.searchParams.get("project") ?? open, clock()),
      },
    });
  }

  async function workflowsRead({ url, who, response }: HandlerContext) {
    response.setHeader("cache-control", "no-store");
    const person = who.via === "cookie" && runtime.leadPrincipal(who);
    if (!person) return sendJson(response, 403, { said: "Sign in to use workflows." });
    try {
      if (url.pathname === "/engine/workflows/edit") {
        const edit = workflowEdit(store, person, url.searchParams.get("project") ?? "", url.searchParams.get("id") ?? "", false, stepSetup());
        if (who.authority !== "full") edit.readOnly = "Sign in fully to save changes.";
        return sendJson(response, 200, { ...edit, says: true });
      }
      if (url.pathname === "/engine/workflows/presets") {
        const repo = url.searchParams.get("project") ?? person.repos[0] ?? "";
        if (url.searchParams.get("newTask") === "1") {
          if (!person.repos.includes(repo) || !runtime.visible(repo)) return sendJson(response, 404, { said: "Choose an available project." });
          const before = url.searchParams.get("before");
          const options = newTaskWorkflows(store, person, repo, before === null ? undefined : Number(before));
          return sendJson(response, 200, { presets: [], feature: "new-task.v1", newTask: { ...options, canChange: options.canChange && who.authority === "full" } });
        }
        const skills = repo && person.repos.includes(repo) ? listAvailableSkills(store, repo) : [];
        return sendJson(response, 200, {
          presets: legacyWorkflowPresets(store, person, repo),
          skills: skills.map(s => ({
            name: s.name,
            label: s.label,
            description: s.description,
            version: s.version,
            source: s.source,
            uiPrimitives: s.uiPrimitives,
            outputs: s.outputs,
          })),
        });
      }
      if (url.pathname === "/engine/workflows/skill-step") {
        const flowId = Number(url.searchParams.get("flow"));
        const cardId = Number(url.searchParams.get("card"));
        if (!Number.isSafeInteger(flowId) || !Number.isSafeInteger(cardId)) return sendJson(response, 400, { said: "Specify flow and card." });
        const flow = visibleFlow(who, flowId);
        if (!flow || !person.repos.includes(flow.repo)) return sendJson(response, 404, { said: "Workflow not found." });
        const definition = flowDefinitionOf(flow);
        const card = store.getFlowCard(cardId);
        if (!definition || !card || card.flow !== flow.id) return sendJson(response, 404, { said: "Card not found." });
        const stage = definition.stages.find(s => s.id === card.stage);
        if (!stage || stage.kind !== "skill") return sendJson(response, 200, { session: null });
        return sendJson(response, 200, { session: card.state === "active" ? readSkillStepSession(card) : null });
      }
      const list = workflowList(store, person, url.searchParams.get("project") ?? undefined, Number(url.searchParams.get("offset")));
      for (const row of list.rows) if (row.id.startsWith("t-")) row.href = "/flows/new?edit=" + encodeURIComponent(row.id) + "&project=" + list.project;
      return sendJson(response, 200, { ...list, canAct: who.authority === "full" });
    } catch {
      return sendJson(response, 409, { said: "Couldn’t load workflows. Check the project and try again." });
    }
  }

  async function workflowWrite({ who, response, posted }: HandlerContext) {
    response.setHeader("cache-control", "no-store");
    const person = who.via === "cookie" && runtime.leadPrincipal(who);
    if (!person) return sendJson(response, 403, { said: "Sign in to use workflows." });
    try {
      if (who.authority !== "full") return sendJson(response, 403, { said: "Sign in fully to use workflows." });
      const body = readForm(posted, CONSOLE_FORMS.workflow);
      for (const key of ["workflow", "digest", "nonce", "step", "act", "project", "id", "revision", "edit", "flow", "card", "action"] as const) if (body.getAll(key).length > 1) throw Error("Choose one workflow.");
      if (body.get("act") === "skill-step") {
        const flowId = Number(body.get("flow"));
        const cardId = Number(body.get("card"));
        if (!Number.isSafeInteger(flowId) || !Number.isSafeInteger(cardId)) return sendJson(response, 400, { said: "Specify flow and card." });
        const flow = visibleFlow(who, flowId);
        if (!flow || !person.repos.includes(flow.repo)) return sendJson(response, 404, { said: "Workflow not found." });
        const definition = flowDefinitionOf(flow);
        if (!definition) return sendJson(response, 409, { said: "This workflow cannot be read." });
        const rawAction: unknown = JSON.parse(body.get("action") ?? "null");
        try {
          const result = applySkillStepAction(store, flow, definition, cardId, person.name, rawAction, clock());
          return sendJson(response, 200, result);
        } catch (err) {
          if (err instanceof SkillStepError) {
            const status = err.code === "not-found" ? 404 : err.code === "not-yours" ? 403 : err.code === "stale" ? 409 : 422;
            return sendJson(response, status, { code: err.code, said: err.message });
          }
          throw err;
        }
      }
      const workflow: unknown = JSON.parse(body.get("workflow") ?? "null");
      if (body.has("act") && body.has("step")) throw Error("Choose one workflow action.");
      if (body.get("step") === "steps") {
        const flow = visibleFlow(who, Number(body.get("flow")));
        if (!flow || !person.repos.includes(flow.repo)) throw Error("This workflow is unavailable.");
        return sendJson(response, 200, liveSteps(store, clock(), person.name, flow.id, Number(body.get("card")), workflow));
      }
      if (body.get("step") === "card") {
        const flow = Number(body.get("flow")), card = Number(body.get("card"));
        const view = Number.isSafeInteger(flow) && Number.isSafeInteger(card)
          && phoneFlowCard(store, flow, card, person, person.repos, options.configDir ?? null);
        if (!view || !view.workflow) throw Error("This workflow is unavailable.");
        return sendJson(response, 200, phoneFlowCardWire(view));
      }
      if (body.get("act") === "say") return sendJson(response, 200, tries.say(person, workflow));
      if (body.get("act") === "save" || body.get("step") === "save") {
        if (body.has("workflow") && (body.has("edit") || body.has("project") || body.has("id") || body.has("revision"))) throw Error("Choose one workflow.");
        const selection = body.has("workflow") ? workflow : { project: body.get("project"), id: body.get("id"),
          revision: Number(body.get("revision")), edit: JSON.parse(body.get("edit") ?? "null") };
        return sendJson(response, 200, saveWorkflowEdit(store, person, selection, clock()));
      }
      const done = store.transact(() => {
        if (body.get("step") === "preview") return previewWorkflow(store, person, workflow, clock(), false);
        if (body.get("step") !== "confirm") throw Error("Review the workflow first.");
        return confirmWorkflow(store, person, { workflow, digest: body.get("digest"), nonce: body.get("nonce") }, clock(), evidenceRoot);
      });
      return sendJson(response, 200, done);
    } catch (error) {
      if (error instanceof WorkflowFieldError || error instanceof EditProblem) return sendJson(response, 409, error.feedback);
      return sendJson(response, 409, { said: error instanceof Error && error.name === "Error" ? error.message : "Couldn’t open this workflow. Review it again." });
    }
  }

  /** GET /engine/automations (the Mac app's Automations screen): the flows /flows lists, from the same projects, as data
   * (flows-ui.ts automationsOf). `canAct`: an approver signed in through a browser or this computer's session, who
   * may post the trigger acts (an API token never may: those rows count the role only through a browser sign-in). */
  async function automationsRead(ctx: HandlerContext): Promise<void> {
    const { url, who, response } = ctx;
    if ([...url.searchParams.keys()].length > 0) return sendJson(response, 400, checkEngineResponse("refusal", { error: "request" }));
    response.setHeader("cache-control", "no-store");
    return sendJson(response, 200, checkEngineResponse("automations", { version: ENGINE_API_VERSION, canAct: who.via === "cookie" && who.role === "approver",
      automations: automationsOf(store, store.listFlows(consoleProjects()), clock(), who.name) }));
  }

  async function flowInsightsRead(ctx: HandlerContext): Promise<void> {
    const { url, who, response } = ctx;
    const flow = visibleFlow(who, Number(pathPart(url, 2)));
    if (flow === null) return sendJson(response, 404, { said: "No such flow in your projects." });
    return sendJson(response, 200, flowInsights(store, flow, clock(), Math.min(90, Math.max(1, Number(url.searchParams.get("days")) || 30))));
  }

  async function flowRunRead(ctx: HandlerContext): Promise<void> {
    const { url, who, response } = ctx;
    const flow = visibleFlow(who, Number(pathPart(url, 2)));
    if (flow === null) return sendJson(response, 404, { said: "No such flow in your projects." });
    const card = store.getFlowCard(Number(pathPart(url, 4)));
    const run = card === null || card.flow !== flow.id ? null : store.flowStepRun(card.id, Number(pathPart(url, 5)));
    if (run === null) return sendJson(response, 404, { said: "No such run." });
    return sendJson(response, 200, { card: run.card, entry: run.entry, script: run.script, version: run.scriptVersion, state: run.state, result: run.result, exitCode: run.exitCode, durationMs: run.durationMs, at: run.finishedAt ?? run.startedAt, log: run.log ?? "" });
  }

  // A flow as a file (flow-share.ts): zones, paths, trigger settings and scripts; never secrets, addresses, names or cards.
  async function flowExportFile(ctx: HandlerContext): Promise<void> {
    const { url, who, response } = ctx;
    const flow = visibleFlow(who, Number(pathPart(url, 2)));
    if (flow === null) return refuse(response, who, 404, "No such flow in your projects.", "/flows");
    let exported: ReturnType<typeof exportFlow>;
    try { exported = exportFlow(store, flow, options.configDir ?? null); }
    catch (error) { return refuse(response, who, 409, error instanceof Error ? error.message : "This flow can't be exported.", `/flows/${flow.id}`); }
    response.setHeader("Content-Disposition", `attachment; filename="${exported.fileName}"`);
    return respond(response, 200, "application/json; charset=utf-8", exported.json);
  }

  async function flowPage(ctx: HandlerContext): Promise<void> {
    const { url, who, response } = ctx;
    const flow = visibleFlow(who, Number(pathPart(url, 2)));
    if (flow === null) return refuse(response, who, 404, "No such flow in your projects.", "/flows");
    const selected = Number(url.searchParams.get("card")), start = Number(url.searchParams.get("start"));
    const view = flowView(store, flow, { name: who.name, approver: who.via === "cookie" && who.role === "approver" }, Number.isSafeInteger(selected) && selected > 0 ? selected : null,
      { dir: options.configDir ?? null, repos: consoleProjects(), startTrigger: Number.isSafeInteger(start) && start > 0 ? start : null,
        sortReady: keyStatus("openrouter", providerHome).set, toolHome, now: clock() });
    if (view.canEdit) Object.assign(view, editorAccess(who));
    if (url.searchParams.get("format") === "json") return respond(response, 200, "application/json; charset=utf-8", JSON.stringify(checkResponse("flowView", view)));
    return sendScreen(response, 200, { title: flow.name, body: html``, chrome: chromeFor(flow.repo, "flows"), workspace: { view } });
  }

  // ---- starter kits: the gallery, and each kit's checklist in a project ------

  async function kitsGallery(ctx: HandlerContext): Promise<void> {
    const { url, response } = ctx;
    // Starter kits live under New flow → With an agent now; a refusal sent here still shows there.
    const problem = url.searchParams.get("problem");
    if (problem !== null) return redirect(response, `/flows/new?group=kits&problem=${encodeURIComponent(problem.slice(0, 400))}`);
    const scheme = url.searchParams.get("theme");
    const theme = scheme === "light" || scheme === "dark" ? scheme : "auto";
    const context = requestContext.getStore();
    if (context) {
      context.theme = theme === "auto" ? null : theme;
      delete context.appearance;
      context.migrateAppearance = false;
      context.accent = null;
    }
    return sendScreen(response, 200, {
      title: "Kit gallery", body: html``, chrome: chromeFor(ctx.project, "settings"),
      workspace: { view: { kind: "kit-gallery", theme } },
    });
  }

  async function kitPage(ctx: HandlerContext): Promise<void> {
    const { url, who, response } = ctx;
    const projects = consoleProjects();
    const canSetUp = who.via === "cookie" && who.role === "approver";
    const kit = kitOf(pathPart(url, 2));
    const repo = url.searchParams.get("repo") ?? (projects.length === 1 ? projects[0]! : "");
    if (kit === null || !projects.includes(repo)) return redirect(response, "/flows/new?group=kits");
    const view = kitViewData(store, kit, repo, options.configDir ?? null, canSetUp, { said: url.searchParams.get("said"), problem: url.searchParams.get("problem") });
    return sendScreen(response, 200, {
      title: kit.name,
      body: html``,
      chrome: chromeFor(repo, "flows"),
      ...(canSetUp && view.steps.some(s => !s.done && s.action === "github") ? { sensitive: true } : {}),
      workspace: { view },
    });
  }

  // ---- v92 / D5: the lead's subagents — the list, and one page per subagent ----

  async function subagentsPage(ctx: HandlerContext): Promise<void> {
    const { url, who, response, project } = ctx;
    const projects = consoleProjects();
    return sendScreen(response, 200, {
      title: "Subagents",
      body: html``,
      chrome: chromeFor(project, "settings"),
      workspace: {
        view: subagentsListViewData(store, store.subagents(projects), projects, who.via === "cookie" && who.role === "approver", {
          said: url.searchParams.get("said"),
          problem: url.searchParams.get("problem"),
          adding: url.searchParams.get("add") === "1",
        }),
      },
    });
  }

  /** D5: subagents were teammates; an old link lands on the same page under Settings → Lead. */
  async function legacySubagentLink(ctx: HandlerContext): Promise<void> {
    const { url, response } = ctx;
    const legacy = /^\/teammates(?:\/([1-9][0-9]{0,9})(\/soul\.md)?)?$/.exec(url.pathname);
    return redirect(response, legacy === null || legacy[1] === undefined ? "/settings/lead#subagents" : `/settings/lead/subagents/${legacy[1]}${legacy[2] ?? ""}`);
  }

  async function subagentPage(ctx: HandlerContext): Promise<void> {
    const { url, who, response } = ctx;
    const mate = visibleSubagent(who, Number(pathPart(url, 4)));
    if (mate === null) return refuse(response, who, 404, "No such subagent in your projects.", "/settings/lead/subagents");
    const approvers = store.listApprovers().map(one => one.name).filter(name => store.accountCanAccess(name, mate.repo));
    const canManage = who.via === "cookie" && who.role === "approver";
    const view = subagentDetailViewData(store, mate, who.name, canManage, approvers, {
      said: url.searchParams.get("said"),
      problem: url.searchParams.get("problem"),
      backupDraft: url.searchParams.get("backupDraft"),
      query: url.searchParams.get("q"),
    });
    const hasPassword = canManage || view.questions.some(q => q.mine && q.isSuggestion);
    return sendScreen(response, 200, {
      title: labelOf(mate),
      body: html``,
      chrome: chromeFor(mate.repo, "settings"),
      ...(hasPassword ? { sensitive: true } : {}),
      workspace: { view },
    });
  }

  async function subagentSoulFile(ctx: HandlerContext): Promise<void> {
    const { url, who, response } = ctx;
    const mate = visibleSubagent(who, Number(pathPart(url, 4)));
    if (mate === null) return refuse(response, who, 404, "No such subagent in your projects.", "/settings/lead/subagents");
    response.writeHead(200, { ...SAFETY, "Content-Type": "text/markdown; charset=utf-8", "Content-Disposition": `attachment; filename="${mate.handle}.md"` });
    return void response.end(mate.soul);
  }

  // ---- workflow recipes: reads -----------------------------------------------

  type RecipeScreen = "run" | "start" | "new" | "edit" | "from-task" | "preview" | "export" | "other";

  /** Preserve saved links. */
  async function recipeLibrary(ctx: HandlerContext): Promise<void> {
    return redirect(ctx.response, "/flows");
  }

  /** One recipe screen in the open project: the editor (start, new, edit, from a task), use, preview, export; any other address is no screen. */
  const recipeScreen = (shown: RecipeScreen) => async (ctx: HandlerContext): Promise<void> => {
    const { url, who, response, now, project } = ctx;
    try {
      const revision = who.via === "cookie" ? who.session.projectRevision : 0;
      const sendRecipe = (view: BrowserRecipeRunView | BrowserRecipeEditorView | BrowserRecipePreviewView) =>
        sendScreen(response, 200, { title: "Workflows", body: html``, chrome: chromeFor(project, "flows"), workspace: { view } });
      if (project === null) return refuse(response, who, 400, "Open a project to customize a workflow.", "/projects");
      const token = url.searchParams.get("preview");
      const preview = token === null ? null : workflowPreview(store, who.name, project, token);
      if (token !== null && preview === null) return refuse(response, who, 404, "No preview in this project.", "/recipes");
      const sourceRevision = url.searchParams.get("revision");
      if (sourceRevision !== null && !/^[1-9][0-9]{0,8}$/.test(sourceRevision)) throw new RecipeError("Choose a valid workflow version.");
      let recipe = preview === null ? findRecipe(store, who.name, project, url.searchParams.get("recipe") ?? "", sourceRevision === null ? undefined : Number(sourceRevision))
        : { id: preview.source, revision: 1, repo: project, document: preview.document, digest: preview.digest, author: who.name };
      // These open on their own words, so no preview can speak for them.
      if (token !== null && (shown === "new" || shown === "from-task")) throw new RecipeError("Open this page without a preview.", 400);
      if (shown === "new") {
        const starter = starterRecipes().find(one => one.id === "small-feature")!;
        recipe = { ...starter, id: "custom", document: { ...starter.document, name: "", description: "", goal: "", outOfScope: null, acceptance: [] } };
      }
      if (shown === "start" && recipe?.id === "small-feature") {
        // This starter supplies the process, but the person supplies the
        // feature. Do not let instructional placeholder text become work.
        recipe = { ...recipe, document: { ...recipe.document, goal: "" } };
      }
      if (shown === "from-task") {
        const id = url.searchParams.get("task") ?? "";
        const ref = store.lookupRef(id), task = store.getTask(id), scope = store.getScope(id);
        if (ref?.repo !== project || task === null || scope === null) throw new RecipeError("No scoped task in this project.", 404);
        recipe = { id: `${copySource(store, id)}-${ref.id}`, revision: 1, repo: project, digest: "", author: who.name, document: {
          format: "standing-orders-recipe", version: 1, name: task.title, description: "Scope and success checks copied from a task. Dependencies, budgets, agents, and approvals use the new work's settings.", goal: scope.goal, outOfScope: scope.outOfScope, touches: scope.touches, acceptance: scope.acceptance,
          planning: "auto", deliverable: ref.deliverable === "report" ? "report" : "branch", schedule: null, costCeilingUsd: null,
        } };
      }
      if (shown === "run") {
        if (recipe === null || recipe.repo === null) throw new RecipeError("Save a project workflow before using it here.", 404);
        return sendRecipe(recipeRunViewData(recipe, project, revision, null, undefined, url.searchParams.get("saved") === "1"));
      }
      if (shown === "preview" && preview !== null) {
        if (preview.document.version === 2 || url.searchParams.get("purpose") === "recipe") return sendRecipe(recipePreviewViewData(preview, revision, "recipe", [], false, now));
        const agents = resolveAgentAuthority(store, project, preview.document.acceptance, now);
        const workers = store.listRunners().filter(one => one.retiredAt === null && one.repos.includes(project) && runnerAlive(one, now));
        const mode = store.activeMode(project, now);
        const readiness = [
          { title: "Project", detail: projectName(project) },
          { title: agents.ok ? "Agents configured" : "Choose your agents", detail: agents.ok ? "The project has an exact agent route. The created work will show the agents it binds." : agents.problem, ...(!restricted() && !agents.ok ? { href: "/control" } : {}) },
          { title: workers.length ? "Worker connected" : "Worker needed", detail: workers.length ? `${workers.length} worker${workers.length === 1 ? " is" : "s are"} answering for this project.` : "Open Toolroll on the machine with this project. Work waits safely until a worker connects." },
          { title: "Approval", detail: mode?.signedBy === who.name ? "Your signed project policy is available. Its scope, expiry, and approval options will be checked at filing." : "Review and approve the created work before it starts.", ...(!restricted() ? { href: "/mode" } : {}) },
        ];
        return sendRecipe(recipePreviewViewData(preview, revision, "workflow", readiness, mode?.signedBy === who.name, now));
      }
      if (recipe === null) return refuse(response, who, 404, "No workflow in this project.", "/recipes");
      if (shown === "export") {
        response.setHeader("Content-Disposition", 'attachment; filename="toolroll-recipe.json"');
        return respond(response, 200, "application/json; charset=utf-8", exportRecipe(recipe.document));
      }
      if (shown === "start" || shown === "new" || shown === "edit" || shown === "from-task") return sendRecipe(recipeEditorViewData(recipe, project, revision, null, undefined, shown === "new" || shown === "from-task" || (shown === "start" && recipe.repo !== null) || recipe.document.version === 2 || url.searchParams.get("purpose") === "recipe", token ?? ""));
      return refuse(response, who, 404, "No workflow screen here.", "/recipes");
    } catch (error) {
      if (error instanceof RecipeError) return refuse(response, who, error.status, error.message, "/recipes");
      throw error;
    }
  };

  // ---- starter kits: changes -------------------------------------------------

  type KitStep = "setup" | "sample" | "github";
  // setting a starter kit up, trying its sample card, and bringing GitHub issues in.
  const kitAct = (step: KitStep) => async (ctx: HandlerContext): Promise<void> => {
    const { url, who, response, posted } = ctx;
    const body = readForm(posted, CONSOLE_FORMS.kit);
    const now = clock();
    const kit = kitOf(pathPart(url, 2));
    const projects = consoleProjects();
    const repo = body.get("repo") ?? "";
    if (kit === null || !projects.includes(repo) || !store.accountCanAccess(who.name, repo)) return redirect(response, `/kits?problem=${encodeURIComponent("Choose one of your projects.")}`);
    const page = (key: "said" | "problem", words: string) => redirect(response, `/kits/${kit.id}?repo=${encodeURIComponent(repo)}&${key}=${encodeURIComponent(words)}`);
    if (step === "setup") {
      // Its tools come with it only on the person's proof (a password, or the session under Passwordless): a grant widens.
      const proved = authenticateApprover(who, body.get("password") ?? "", repo).ok;
      const made = await setUpKit(store, kit, repo, who.name, now, options.configDir ?? null, { toolHome }, proved ? { widening: "proved" } : {});
      return page(made.ok ? "said" : "problem", made.said);
    }
    if (step === "github") {
      // Issues from anyone on GitHub come into a flow: a widening, so it takes a password (chat-management.md §0a.3).
      if (!authenticateApprover(who, body.get("password") ?? "", repo).ok) return page("problem", "Enter your Toolroll password to bring in GitHub issues. Nothing changed.");
      const made = addKitGithubTrigger(store, kit, repo, who.name, now, options.configDir ?? null, "proved");
      return page(made.ok ? "said" : "problem", made.said);
    }
    const tried = addKitSample(store, kit, repo, who.name, now);
    if (!tried.ok) return page("problem", tried.said);
    // The subagent picks it up on the worker's next pass (a few seconds); its flow opens on the card.
    try { advanceFlows(store, repo, now, { evidenceRoot }); } catch { /* the worker's next pass moves it */ }
    return redirect(response, tried.href);
  };

  // ---- v92: looking after subagents, and answering their questions -----------

  async function answerSubagentQuestionSend(ctx: HandlerContext): Promise<void> {
    const { url, who, request, response, posted } = ctx;
    const body = readForm(posted, CONSOLE_FORMS.subagents);
    const now = clock();
    const wantsJson = (request.headers.accept ?? "").includes("application/json");
    if (who.via !== "cookie") return refuse(response, who, 403, "Sign in to do that.", "/settings/lead/subagents");
    const question = store.subagentQuestion(Number(pathPart(url, 5)));
    const card = question === null ? null : store.getFlowCard(question.card);
    const flow = card === null ? null : store.getFlow(card.flow);
    const done = question === null || flow === null || !visible(flow.repo) ? { ok: false as const, said: "No such question." }
      // Accepting a looser rule it suggested takes the password (chat-management.md §0a.3); every other answer doesn't.
      : question.suggestion !== null && body.get("choice") === ACCEPT_SUGGESTION && !authenticateApprover(who, body.get("password") ?? "").ok
        ? { ok: false as const, said: "Enter your Toolroll password to change the rule." }
        : answerSubagentQuestion(store, question.id, { choice: body.get("choice"), text: body.get("text"), by: who.name, via: "web", ...(question.suggestion !== null ? { widening: "proved" as const } : {}) }, now);
    if (wantsJson) return respond(response, done.ok ? 200 : 409, "application/json; charset=utf-8", JSON.stringify(done));
    const back = question === null ? "/settings/lead/subagents" : `/settings/lead/subagents/${question.subagent}`;
    return redirect(response, `${back}?${done.ok ? "said" : "problem"}=${encodeURIComponent(done.said)}`);
  }

  async function newSubagent(ctx: HandlerContext): Promise<void> {
    const { who, response, posted } = ctx;
    const body = readForm(posted, CONSOLE_FORMS.subagents);
    const now = clock();
    if (who.via !== "cookie") return refuse(response, who, 403, "Sign in to do that.", "/settings/lead/subagents");
    const projects = consoleProjects();
    const repo = body.get("repo") ?? "";
    if (!projects.includes(repo)) return redirect(response, `/settings/lead/subagents?problem=${encodeURIComponent("Choose one of your projects.")}`);
    const template = body.get("template") ?? "";
    const made = createSubagentFrom(store, { repo, template: template === "blank" ? null : template, name: body.get("name"), soul: template === "blank" ? BLANK_SOUL.replace("name: \n", `name: ${(body.get("name") ?? "").trim() || "Sam"}\n`).replace("role: \n", "role: Assistant\n") : null, by: who.name }, now);
    return made.ok ? redirect(response, `/settings/lead/subagents/${made.id}?said=${encodeURIComponent(made.said)}`) : redirect(response, `/settings/lead/subagents?problem=${encodeURIComponent(made.said)}`);
  }

  type SubagentPart = "soul" | "state" | "note" | "settings" | "summary" | "tools" | "memory" | "routines" | "week";
  const subagentAct = (part: SubagentPart) => async (ctx: HandlerContext): Promise<void> => {
    const { url, who, request, response, posted } = ctx;
    const body = readForm(posted, CONSOLE_FORMS.subagents);
    const now = clock();
    const wantsJson = (request.headers.accept ?? "").includes("application/json");
    if (who.via !== "cookie") return refuse(response, who, 403, "Sign in to do that.", "/settings/lead/subagents");
    const mate = visibleSubagent(who, Number(pathPart(url, 4)));
    if (mate === null) return refuse(response, who, 404, "No such subagent in your projects.", "/settings/lead/subagents");
    const back = `/settings/lead/subagents/${mate.id}`;
    if (part === "soul") {
      const soul = body.get("soul") ?? "";
      const saved = saveSoul(store, mate, soul, who.name, now);
      if (!saved.ok) {
        const approvers = store.listApprovers().map(one => one.name).filter(name => store.accountCanAccess(name, mate.repo));
        const view = subagentDetailViewData(store, mate, who.name, true, approvers, { problem: saved.said, soulDraft: soul });
        return sendScreen(response, 400, { title: labelOf(mate), body: html``, chrome: chromeFor(mate.repo, "flows"), sensitive: true, workspace: { view } });
      }
      return redirect(response, `${back}?said=${encodeURIComponent(saved.said)}`);
    }
    if (part === "week") {
      // v97: undo one of its tool calls, or send the week's report now.
      const done = body.get("op") === "undo" ? await undoCall(store, mate, Number(body.get("id")), who.name, { toolHome }, now)
        : sendSubagentWeeklies(store, mate.repo, now, mate.id) > 0 ? { ok: true as const, said: `Sent the week's report to ${mate.manager}.` } : { ok: false as const, said: "The report couldn't be sent." };
      if (wantsJson) return respond(response, done.ok ? 200 : 409, "application/json; charset=utf-8", JSON.stringify(done));
      return redirect(response, `${back}?${done.ok ? "said" : "problem"}=${encodeURIComponent(done.said)}#week`);
    }
    if (part === "routines") {
      // v96: its routines: add one, try one now, or remove one.
      const op = body.get("op"), routine = Number(body.get("id"));
      const hooks = options.configDir ?? null;
      const changed = op === "add" ? addRoutine(store, mate, body.get("schedule") ?? "", body.get("text") ?? "", who.name, now, hooks)
        : op === "run" ? runRoutine(store, mate, routine, who.name, now)
        : removeRoutine(store, mate, routine, now, hooks);
      if (changed.ok && op === "run") { try { advanceFlows(store, mate.repo, now, { evidenceRoot }); } catch { /* the worker's next pass moves it */ } }
      return redirect(response, `${back}?${changed.ok ? "said" : "problem"}=${encodeURIComponent(changed.said)}#desk`);
    }
    if (part === "memory") {
      // v95: edit or forget one thing it remembers.
      const memory = Number(body.get("id"));
      const changed = body.get("op") === "forget" ? forgetMemory(store, mate, memory, who.name, now) : editMemory(store, mate, memory, body.get("text") ?? "", who.name, now);
      return redirect(response, `${back}?${changed.ok ? "said" : "problem"}=${encodeURIComponent(changed.said)}#memory`);
    }
    if (part === "tools") {
      // v94: which project tools it may use, and its rule for each action.
      const tool = body.get("tool") ?? "", op = body.get("op");
      const grant = store.subagentGrant(mate.id, tool);
      // Giving a subagent a tool widens what it does unasked: a password (chat-management.md §0a.3). Revoking and
      // tightening a rule don't need one.
      if (op === "grant" && !authenticateApprover(who, body.get("password") ?? "", mate.repo).ok) {
        return redirect(response, `${back}?problem=${encodeURIComponent(`Enter your Toolroll password to let ${nameOf(mate)} use ${tool}. Nothing changed.`)}#tools`);
      }
      const changed = op === "grant" ? await grantTool(store, mate, tool, who.name, now, { toolHome }, { widening: "proved" })
        : op === "revoke" ? revokeTool(store, mate, tool, who.name, now)
        : grant === null ? { ok: false as const, said: `${nameOf(mate)} doesn't use ${tool}.` } : (() => {
          // Loosening a rule widens what it does unasked: a password (chat-management.md §0a.3); tightening needs none.
          const changes = rulesFromForm(grant, key => body.sent.get(key));
          const tried = setToolRules(store, mate, tool, changes, who.name, now);
          if (tried.ok || !/takes your password/.test(tried.said)) return tried;
          if (!authenticateApprover(who, body.get("password") ?? "", mate.repo).ok) return { ok: false as const, said: `Enter your Toolroll password to let ${nameOf(mate)} do more on its own. Nothing changed.` };
          return setToolRules(store, mate, tool, changes, who.name, now, { widening: "proved" });
        })();
      return redirect(response, `${back}?${changed.ok ? "said" : "problem"}=${encodeURIComponent(changed.said)}#tools`);
    }
    const done = part === "state" ? setSubagentState(store, mate, body.get("state") === "removed" ? "removed" : body.get("state") === "paused" ? "paused" : "active", who.name, now)
      : part === "note" ? tellSubagent(store, mate, body.get("note") ?? "", who.name, now)
      : part === "settings" ? subagentSettings(store, mate, { model: body.get("model") ?? "default", dailyTurns: Number(body.get("dailyTurns")), manager: body.get("manager") ?? mate.manager,
          ...(body.get("backupPresent") === "1" ? { codexBackupModel: (body.get("codexBackupModel") ?? "").trim() || null } : {}) }, who.name, now,
          { proveBackup: () => authenticateApprover(who, body.get("password") ?? "", mate.repo).ok })
      : sendSubagentSummaries(store, mate.repo, now, mate.id) > 0 ? { ok: true as const, said: `Sent today's summary to ${mate.manager}.` } : { ok: false as const, said: "The summary couldn't be sent." };
    if (part === "state" && body.get("state") === "removed" && done.ok) return redirect(response, `/settings/lead/subagents?said=${encodeURIComponent(done.said)}`);
    return redirect(response, `${back}?${done.ok ? "said" : "problem"}=${encodeURIComponent(done.said)}${part === "settings" && !done.ok && body.get("backupPresent") === "1" ? `&backupDraft=${encodeURIComponent(body.get("codexBackupModel") ?? "")}` : ""}${part === "note" ? "#memory" : part === "settings" ? "#backup" : ""}`);
  };

  // ---- flows: making one -----------------------------------------------------

  // Flows → New → a template: preview these answers, or create exactly what was previewed.
  async function createFromGallery(ctx: HandlerContext): Promise<void> {
    const { url, who, response, posted } = ctx;
    const body = readForm(posted, CONSOLE_FORMS.galleryUse);
    const template = galleryTemplateOf(pathPart(url, 3));
    const projects = consoleProjects();
    if (template === null) return refuse(response, who, 404, "There's no template by that name.", "/flows/new");
    // Not in the route table: an unknown template is a 404 for anyone first, and a demo creates nothing.
    if (who.via !== "cookie" || who.role !== "approver" || store.isDemo()) return refuse(response, who, 403, "Sign in as an approver to create flows.", "/flows/new");
    const repo = body.get("repo") ?? "";
    if (!projects.includes(repo)) return refuse(response, who, 404, "Choose one of your projects.", "/flows/new");
    const answers: GalleryAnswers = { ...Object.fromEntries(template.asks.map(ask => [ask.key, body.get(ask.key) ?? ""])), ...(body.get("send-result") === "yes" ? { "send-result": "yes" } : {}) };
    const name = (body.get("name") ?? "").replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 80) || template.name;
    if (body.get("intent") !== "create") return sendGalleryUse(response, who, template, projects, repo, answers, name, null);
    // A template whose trigger brings in items from anyone takes the password (chat-management.md §0a.3).
    const anyone = galleryAdmitsAnyone(template);
    if (anyone && !authenticateApprover(who, body.get("password") ?? "", repo).ok) return sendGalleryUse(response, who, template, projects, repo, answers, name, "Enter your Toolroll password. This workflow accepts items from anyone.");
    const used = useGalleryTemplate(store, template, repo, answers, { previewed: body.get("previewed") ?? "", name, by: who.name, now: clock(), dir: options.configDir ?? null, ...(anyone ? { widening: "proved" as const } : {}) });
    if (!used.ok) return sendGalleryUse(response, who, template, projects, repo, answers, name, used.said);
    return redirect(response, `/flows/${used.flow}`);
  }

  async function createFlow(ctx: HandlerContext): Promise<void> {
    const { who, response, posted } = ctx;
    const body = readForm(posted, CONSOLE_FORMS.flows);
    const now = clock();
    const projects = consoleProjects();
    const repo = body.get("repo") ?? "";
    if (!projects.includes(repo)) return redirect(response, `/flows?problem=${encodeURIComponent("Choose one of your projects.")}`);
    const template = FLOW_TEMPLATES.find(one => one.id === body.get("template")) ?? FLOW_TEMPLATES[0]!;
    const name = (body.get("name") ?? "").replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 80) || template.label;
    // Older forms have no review for an automatic start. Open the template's review before creating it.
    if (template.trigger) return redirect(response, `/flows/new/${template.id}?repo=${encodeURIComponent(repo)}`);
    const made = store.createFlow({ repo, name, definitionJson: JSON.stringify(template.definition), by: who.name }, now);
    return redirect(response, `/flows/${made}`);
  }

  // A first look (v88): the Email replies template with one sample question, which Claude drafts a reply to straight away.
  async function createExampleFlow(ctx: HandlerContext): Promise<void> {
    const { who, response, posted } = ctx;
    const body = readForm(posted, CONSOLE_FORMS.flows);
    const now = clock();
    const projects = consoleProjects();
    const repo = body.get("repo") ?? "";
    if (!projects.includes(repo)) return redirect(response, `/flows?problem=${encodeURIComponent("Choose one of your projects.")}`);
    const template = FLOW_TEMPLATES.find(one => one.id === "email-replies")!;
    const id = store.createFlow({ repo, name: "Customer replies (example)", definitionJson: JSON.stringify(template.definition), by: who.name }, now);
    addCardToFlow(store, store.getFlow(id)!, { title: "Do you ship to Canada?", description: "Hi! I'm thinking of ordering but I live in Toronto. Do you ship there, and how long does it take? — sam@example.com", stage: null }, who.name, now);
    return redirect(response, `/flows/${id}`);
  }

  // A flow file, chosen or fetched from a gist: previewed in plain words, then made with its triggers off and its scripts held.
  async function importFlowFile(ctx: HandlerContext): Promise<void> {
    const { who, response, posted } = ctx;
    const body = readForm(posted, CONSOLE_FORMS.flows);
    const now = clock();
    const projects = consoleProjects();
    const repo = body.get("repo") ?? "";
    const back = (problem: string) => redirect(response, `/flows?problem=${encodeURIComponent(problem)}`);
    if (!projects.includes(repo)) return back("Choose one of your projects.");
    let document = body.get("document") ?? "";
    const address = (body.get("url") ?? "").trim();
    let file: ReturnType<typeof parseFlowFile>;
    try {
      if (document.trim() === "" && address !== "") document = await fetchFlowFile(address, options.flowFetch);
      if (document.trim() === "") return back("Choose a workflow file or give its address.");
      file = parseFlowFile(document);
    } catch (error) {
      if (error instanceof FlowFileError) return back(error.message);
      throw error;
    }
    const given = Object.fromEntries(file.parameters.flatMap(one => body.has(`param.${one.id}`) ? [[one.id, body.get(`param.${one.id}`) ?? ""]] : []));
    // What was previewed: the file and every value it resolved to (a default the first preview filled in included).
    const previewedOf = (plan: FlowImportPlan | null) => createHash("sha256").update(`${document}\0${JSON.stringify(plan?.values ?? given)}`).digest("hex").slice(0, 32);
    const page = (plan: FlowImportPlan | null, problem: string | null, status: number) => sendScreen(response, status, {
      title: `Import ${file.name}`,
      body: html``,
      chrome: chromeFor(repo, "flows"),
      workspace: { view: flowImportViewData({ plan, file, document, repo, values: given, previewed: previewedOf(plan), problem }) },
    });
    let plan: FlowImportPlan;
    try { plan = planFlowImport(store, repo, file, given, who.name); }
    catch (error) {
      if (error instanceof FlowFileError) return page(null, error.message, 400);
      throw error;
    }
    if (body.get("confirm") === "yes") {
      if (body.get("previewed") !== previewedOf(plan)) return page(plan, "What you filled in changed. Check the preview again, then import.", 409);
      try { return redirect(response, `/flows/${importFlow(store, plan, who.name, now, options.configDir ?? null).id}`); }
      catch (error) { return page(plan, error instanceof Error ? error.message : "That flow couldn't be imported.", 400); }
    }
    return page(plan, null, 200);
  }

  // ---- flows: changing one (answers the editor's JSON) -----------------------

  /** What every change to one flow starts from: its form, the flow (else the editor hears 404), and how a change settles. Null once answered.
   * `inPlace`: a terminal client's act (the Mac app) hears `{ outcome, words }` as its other acts do, never the canvas's
   * view; it shapes only the answer, read after every decision.
   * `stops`: archiving and cancelling a card stay open to whoever approves on the project; the answer shows nothing more. */
  function openFlowChange(ctx: HandlerContext, { inPlace = false, stops = false } = {}) {
    const { url, who, response, posted } = ctx;
    const body = readForm(posted, CONSOLE_FORMS.flows);
    const now = clock();
    const answer = (status: number, payload: Record<string, unknown>) => sendJson(response, status, !inPlace ? payload
      : { outcome: status < 400 && payload["ok"] === true ? "done" : "refused", words: typeof payload["said"] === "string" ? payload["said"] : "" });
    const projects = consoleProjects();
    const flow = stops ? projectFlow(Number(pathPart(url, 2))) : visibleFlow(who, Number(pathPart(url, 2)));
    if (flow === null) { answer(404, { ok: false, said: "No such flow in your projects." }); return null; }
    const definition = flowDefinitionOf(flow);
    const dir = options.configDir ?? null;
    const viewNow = () => ({
      ...flowView(store, store.getFlow(flow.id) ?? flow, { name: who.name, approver: true }, null, { dir, repos: projects, sortReady: keyStatus("openrouter", providerHome).set, toolHome, now }),
      ...editorAccess(who),
    });
    const settle = (said: string, extra: Record<string, unknown> = {}) => {
      // Move what can move right away (a message, a decision's next zone); workers file and run the tasks.
      try { advanceFlows(store, flow.repo, now, { evidenceRoot }); } catch { /* the next worker pass retries */ }
      return answer(200, inPlace || !seesFlow(flow, who.name) ? { ok: true, said } : { ok: true, said, view: viewNow(), ...extra });
    };
    return { body, now, answer, projects, flow, definition, dir, viewNow, settle, inPlace };
  }

  type FlowAction = "save" | "cards" | "archive" | "scripts" | "linear-key" | "hooks-address" | "secrets" | "triggers" | "unattended" | "unattended-off" | "browser" | "browser-off";
  const flowAct = (action: FlowAction) => async (ctx: HandlerContext): Promise<void> => {
    const { who, response } = ctx;
    const change = openFlowChange(ctx, { stops: action === "archive" });
    if (change === null) return;
    const { body, now, answer, flow, definition, dir, settle } = change;
    if (action === "triggers") {
      let raw: unknown;
      try { raw = JSON.parse(body.get("trigger") ?? "null"); } catch { return answer(400, { ok: false, said: "That trigger couldn't be read." }); }
      // A trigger that takes deliveries mints an address: a credential act (docs/plans/passwordless.md).
      const ingress = rawTakesDeliveries(raw);
      if (ingress && !authenticateCredential(who, body.get("password") ?? "").ok) return answer(403, { ok: false, said: "Enter your Toolroll password to make a webhook address." });
      // Items from anyone: a widening, an ordinary step-up (chat-management.md §0a.3).
      const anyone = !ingress && rawAdmitsAnyone(raw);
      if (anyone && !authenticateApprover(who, body.get("password") ?? "", flow.repo).ok) return answer(403, { ok: false, said: "Enter your Toolroll password to bring in items from anyone." });
      const made = addFlowTriggerTo(store, flow, raw, who.name, now, dir, ingress ? { ingress: "proved" } : anyone ? { widening: "proved" } : {});
      if (made.ok) await prepareUnattendedCandidates(store, flow.id);
      return made.ok ? settle(made.said, made.reveal === null ? {} : { reveal: made.reveal }) : answer(400, { ok: false, said: made.message });
    }
    if (action === "scripts") {
      // The project's script library, reached from any of its flows.
      if (body.get("approve") === "yes") {
        // The approval covers the version and content the panel showed (its version and digest ride back).
        const version = Number(body.get("version")), digest = body.get("digest") ?? "";
        const approved = Number.isSafeInteger(version) && version > 0 && digest !== "" ? store.approveFlowScript(flow.repo, body.get("name") ?? "", { version, digest }) : "changed";
        return approved === "approved" ? settle("Approved. Zones that run it go on.")
          : approved === "changed" ? answer(409, { ok: false, said: "This script changed since you read it. Read the new script, then approve it. Nothing was approved." })
          : answer(404, { ok: false, said: "That script isn't waiting for approval." });
      }
      if (body.get("remove") === "yes") return store.removeFlowScript(flow.repo, body.get("name") ?? "", who.name, now) ? settle("Script removed. Zones that ran it wait until it's back.") : answer(404, { ok: false, said: "There's no script by that name." });
      const saved = saveScript(store, flow.repo, { name: body.get("name"), about: body.get("about"), body: body.get("body"), timeoutMinutes: body.get("timeoutMinutes"), language: body.get("language"), file: body.get("file") }, who.name, now);
      if (saved.ok) await prepareUnattendedCandidates(store, flow.id);
      return saved.ok ? settle(saved.said) : answer(400, { ok: false, said: saved.message });
    }
    if (action === "linear-key" || action === "hooks-address") {
      // Installation settings, set from the flow they are needed on.
      if (dir === null) return answer(409, { ok: false, said: "These settings are kept on the console's computer." });
      if (action === "hooks-address") {
        const saved = saveHooksBase(dir, body.get("address") ?? "");
        return saved.ok ? settle(saved.base === null ? "Public address cleared." : "Public address saved.") : answer(400, { ok: false, said: saved.message });
      }
      if (body.get("remove") === "yes") { removeLinearKey(dir); return settle("Linear key removed."); }
      // Saving an API key is a credential act: a password typed now, never the session.
      if (!authenticateCredential(who, body.get("password") ?? "").ok) return answer(403, { ok: false, said: "Enter your Toolroll password to save a key." });
      const saved = saveLinearKey(dir, body.get("key") ?? "");
      return saved.ok ? settle("Linear key saved on this computer.") : answer(400, { ok: false, said: saved.message });
    }
    if (action === "archive") { store.archiveFlow(flow.id, who.name, now); return redirect(response, "/flows"); }
    const renewAccess = action === "unattended" && body.get("confirm") === "computer-access";
    if (action === "unattended" && !renewAccess) {
      // The owner's password signs exactly the terms the panel showed; a flow saved meanwhile is refused (sawRevision).
      if (!authenticateApprover(who, body.get("password") ?? "").ok) return answer(403, { ok: false, said: "That password isn't right. Nothing was signed." });
      const asked = parseUnattendedAsk({ days: body.get("days"), budget: body.get("budget"), runs: body.get("runs"), include: body.get("include") });
      if (!asked.ok) return answer(400, { ok: false, said: asked.message });
      const signed = await signUnattended(store, { flow: flow.id, signer: who.name, ask: asked.ask, sawRevision: Number(body.get("revision")), sawSchedules: body.get("schedules") ?? "" }, now);
      return signed.ok ? settle(`Runs on its own until ${untilWords(signed.grant.absoluteExpiry)}.`) : answer(409, { ok: false, said: signed.message });
    }
    if (action === "unattended-off") {
      return revokeUnattended(store, flow.id, who.name, now) ? settle("It no longer runs on its own. New cards wait for you.") : answer(409, { ok: false, said: "It wasn't running on its own." });
    }
    if (action === "browser" || renewAccess) {
      // A person's own step-up (a lead's or remote run's token never gets here: route table), then signFlowBrowser
      // re-reads the flow, its zones and scripts in its one write and refuses unless they are the digest the panel showed.
      // Browser use reaches the web from the flow: a credential act (network reach), a password typed now.
      const proved = authenticateCredential(who, body.get("password") ?? "", flow.repo);
      if (!proved.ok) return answer(403, { ok: false, said: "That password isn't right. Nothing was approved." });
      if (renewAccess) {
        if (who.via !== "cookie" || who.authority !== "full") return answer(403, { ok: false, said: "Sign in as the workflow owner to approve access." });
        const renewed = renewFlowAccess(store, flow.id, { signer: who.name, generation: who.session.generation, proof: proved.method, digest: body.get("digest") ?? "" }, now);
        return renewed ? settle("Access approved. Review any browser or unattended approvals separately.")
          : answer(409, { ok: false, said: "The workflow or your access changed. Reload and review it again." });
      }
      const signed = signFlowBrowser(store, { flow: flow.id, signer: who.name, proof: proved.method, sawDigest: body.get("digest") ?? "", console: { generation: who.via === "cookie" ? who.session.generation : -1 } }, now);
      return signed.ok ? settle(`Browser allowed. ${signed.grant.zones.length === 1 ? "Its script" : "Its scripts"} can start Chromium now.`) : answer(409, { ok: false, said: signed.message });
    }
    if (action === "browser-off") {
      return revokeFlowBrowser(store, flow.id, who.name, now) ? settle("Browser turned off. Its browser steps wait until someone allows it again.") : answer(409, { ok: false, said: "Browser use wasn't allowed for this flow." });
    }
    if (action === "save") {
      const person = who.via === "cookie" && runtime.leadPrincipal(who);
      if (!person || who.authority !== "full") return answer(403, { ok: false, said: "Sign in fully to save changes." });
      let revision: number;
      try { ({ revision } = saveCanvas(store, person, flow, body.sent, now)); }
      catch (error) {
        if (error instanceof EditProblem) return answer(error.path === "revision" ? 409 : 400, { ok: false, ...error.feedback });
        return answer(400, { ok: false, said: "This workflow couldn’t be saved. Check the steps and try again." });
      }
      return settle("Saved.", { revision });
    }
    if (action === "secrets") {
      // A web request's secret: written here, used only in its headers, never shown back.
      if (dir === null) return answer(409, { ok: false, said: "Secrets are kept on the console's computer." });
      const saved = setFlowSecret(dir, flow.repo, (body.get("name") ?? "").trim(), body.get("value") ?? "");
      if (saved.ok) await prepareUnattendedCandidates(store, flow.id);
      return saved.ok ? settle(saved.said) : answer(400, { ok: false, said: saved.message });
    }
    // Adding a card.
    if (definition === null) return answer(409, { ok: false, said: "This flow's drawing can't be read. Save it again from the editor." });
    const added = addCardToFlow(store, flow, { title: body.get("title"), description: body.get("description"), stage: body.get("stage"), ...ownWords(who.via === "cookie") }, who.name, now);
    return added.ok ? settle("Card added.") : answer(400, { ok: false, said: added.message });
  };

  type CardVerb = "move" | "decide" | "choose" | "cancel" | "comment" | "assign" | "watch";
  const cardAct = (verb: CardVerb) => async (ctx: HandlerContext): Promise<void> => {
    const { url, who } = ctx;
    const change = openFlowChange(ctx, { stops: verb === "cancel" });
    if (change === null) return;
    const { body, now, answer, projects, flow, definition, settle } = change;
    if (definition === null) return answer(409, { ok: false, said: "This flow's drawing can't be read. Save it again from the editor." });
    const target = store.getFlowCard(Number(pathPart(url, 4)));
    if (target === null || target.flow !== flow.id) return answer(404, { ok: false, said: "That card isn't in this flow." });
    if (definition.dynamic && (verb === "choose" || verb === "decide") && body.get("entry") !== String(target.entry))
      return answer(409, { ok: false, said: "This step changed. Review it again." });
    const guardStep = <T>(run: () => T) => !body.has("step") ? run() : store.transact(() =>
      stepMatches(store, clock(), who.name, body.get("step"), verb === "choose" ? "flow.card.choose" : "flow.card.decide",
        { flow: flow.id, card: target.id }) ? run() : { ok: false as const, message: "The step changed. Refresh the workflow." });
    if (verb === "move") {
      if (!definition.stages.some(one => one.id === body.get("stage"))) return answer(400, { ok: false, said: "Choose a step in this workflow." });
      const moved = moveCardInFlow(store, target, body.get("stage") ?? "", who.name, now);
      return !moved.ok ? answer(409, { ok: false, said: moved.message }) : moved.said === "Already there." ? answer(200, { ok: true, said: moved.said }) : settle(moved.said);
    }
    if (verb === "decide") {
      const decision = body.get("decision") === "approve" ? "approve" : body.get("decision") === "send-back" ? "send-back" : null;
      if (decision === null) return answer(400, { ok: false, said: "Approve it or send it back." });
      const note = (body.get("note") ?? "").trim() || null;
      if (note !== null && note.length > LIMITS.note) return answer(400, { ok: false, said: `Keep the note to ${LIMITS.note.toLocaleString("en-US")} characters; this is ${note.length.toLocaleString("en-US")}.` });
      // The visit the page showed. An older app names none: its yes can't be for a result that changed since it was asked.
      const named = /^[1-9][0-9]{0,9}$/.test(body.get("entry") ?? "") ? Number(body.get("entry")) : null;
      if (named === null && decision === "approve" && asksAgain(store, target)) return answer(409, { ok: false, said: "The result changed. Update the Mac app, or approve in the browser." });
      const decided = guardStep(() => decideFlowCard(store, { card: target.id, ...(named === null ? {} : { entry: named }), decision, note, ...ownWords(who.via === "cookie"), actor: who.name, repos: projects, evidenceRoot, draft: body.get("draft"), where: "the console" }, now));
      return decided.ok ? settle(decided.said) : answer(409, { ok: false, said: decided.message });
    }
    if (verb === "choose") {
      // "Person chooses": one of the zone's options (by its place and words), or a reply that becomes the note.
      const choice = /^[0-9]$/.test(body.get("choice") ?? "") ? Number(body.get("choice")) : null;
      const chosen = guardStep(() => chooseFlowCard(store, { card: target.id, ...(/^[1-9][0-9]{0,9}$/.test(body.get("entry") ?? "") ? { entry: Number(body.get("entry")) } : {}), choice,
        ...(choice !== null && body.get("label") !== null ? { label: body.get("label")! } : {}), note: choice === null ? body.get("note") : null, ...ownWords(who.via === "cookie"), actor: who.name, where: "Toolroll", repos: projects, evidenceRoot }, now));
      return chosen.ok ? settle(chosen.said) : answer(409, { ok: false, said: chosen.message });
    }
    if (verb === "comment") {
      const commented = commentOnFlowCard(store, target, who.name, body.get("body"), now);
      return commented.ok ? settle(commented.said) : answer(400, { ok: false, said: commented.message });
    }
    if (verb === "assign") {
      const assigned = assignFlowCard(store, target, body.get("owner") || null, who.name, now);
      return assigned.ok ? settle(assigned.said) : answer(400, { ok: false, said: assigned.message });
    }
    if (verb === "watch") return settle(watchFlowCard(store, target, who.name, body.get("watching") !== "no", now).ok ? body.get("watching") === "no" ? "You won't hear about this card unless someone mentions you." : "You'll hear about this card." : "Done.");
    const cancelled = cancelFlowCard(store, target, who.name, now);
    return cancelled.ok ? settle(cancelled.said) : answer(409, { ok: false, said: cancelled.message });
  };

  type TriggerVerb = "pause" | "resume" | "remove" | "check" | "press" | "renew" | "secret" | "setup" | "sender" | "scope" | "share" | "unshare" | "dropped";
  /** The trigger acts a local owner may make (the Mac app's Automations screen), each its own act; every other verb is
   * refused to one, here as well as by the route table. */
  const LOCAL_TRIGGER_ACTS: Partial<Record<TriggerVerb, LocalOwnerAct>> = { pause: "trigger-pause", resume: "trigger-resume", check: "trigger-run", press: "trigger-run" };
  const triggerAct = (verb: TriggerVerb) => async (ctx: HandlerContext): Promise<void> => {
    const { url, who } = ctx;
    const localAct = LOCAL_TRIGGER_ACTS[verb];
    const change = openFlowChange(ctx, { inPlace: localAct !== undefined && requestContext.getStore()?.terminalAct === true });
    if (change === null) return;
    const { body, now, answer, flow, dir, viewNow, settle, inPlace } = change;
    const trigger = store.getFlowTrigger(Number(pathPart(url, 4)));
    if (trigger === null || trigger.flow !== flow.id || trigger.state === "removed") return answer(404, { ok: false, said: "That trigger isn't on this flow." });
    // A local owner (no password) acts only as exactly this verb's act, still standing now: read again at the write
    // (inside its transaction), or right before a check starts (its writes re-check that the owner still stands).
    const localOwner = who.via === "cookie" && who.authority !== "full";
    const ownerStands = () => !localOwner || (localAct !== undefined && localActNow(store, localAct) !== null);
    const ownerRefused = () => answer(403, { ok: false, said: localOwnerRefusal(store.accountOf(who.name)?.passwordSet === true, `/flows/${flow.id}`).message });
    if (!ownerStands()) return ownerRefused();
    if (verb === "pause" || verb === "resume") {
      // The trigger as it is now, read in the write's own transaction: a removed one is never turned on again.
      const done = store.transact(() => {
        const current = store.getFlowTrigger(trigger.id);
        if (current === null || current.flow !== flow.id || current.state === "removed") return "gone" as const;
        if (!ownerStands()) return "refused" as const;
        setFlowTriggerOn(store, current, verb === "resume", now, who.name);
        return "done" as const;
      });
      if (done === "gone") return answer(404, { ok: false, said: "That trigger isn't on this flow." });
      if (done === "refused") return ownerRefused();
      return settle(verb === "pause" ? "Trigger paused." : "Trigger on again.");
    }
    if (verb === "remove") { removeFlowTrigger(store, trigger, now, dir, who.name); return settle("Trigger removed."); }
    // A public form link and a new webhook address each open a way in: credential acts, a password typed now.
    if ((verb === "share" || verb === "renew") && !authenticateCredential(who, body.get("password") ?? "").ok) {
      return answer(403, { ok: false, said: verb === "share" ? "Enter your Toolroll password to share a form link." : "Enter your Toolroll password to make a new address." });
    }
    if (verb === "share") {
      const shared = shareFlowButton(store, trigger, now, dir);
      return shared.ok ? settle(shared.said, { reveal: shared.reveal }) : answer(409, { ok: false, said: shared.message });
    }
    if (verb === "unshare") { stopSharingFlowButton(store, trigger, now); return settle("The form link no longer works."); }
    // v126: a person has seen that deliveries were turned away (the banner stays until then).
    if (verb === "dropped") { store.clearFlowDeliveriesDropped(trigger.id); return settle("Cleared."); }
    if (verb === "press") {
      let answers: unknown;
      try { answers = JSON.parse(body.get("answers") ?? "[]"); } catch { answers = []; }
      const pressed = store.transact(() => ownerStands() ? pressFlowButton(store, trigger, Array.isArray(answers) ? answers : [], who.name, now) : null);
      if (pressed === null) return ownerRefused();
      return pressed.ok ? settle(pressed.said) : answer(400, { ok: false, said: pressed.message });
    }
    if (verb === "check") {
      const checked = await checkFlowTriggerNow(store, trigger, now, { gh: options.flowTriggerIo?.gh ?? execRun, fetch: options.flowTriggerIo?.fetch ?? fetch, dir, ...(options.flowTriggerIo?.mail === undefined ? {} : { mail: options.flowTriggerIo.mail }),
        // A schedule's script, run now (v90): in a clean folder beside the database, inside the agents' fence.
        shell: options.flowTriggerIo?.shell ?? execRun, scratch: options.flowTriggerIo?.scratch ?? join(dir ?? tmpdir(), "flow-scratch") });
      try { advanceFlows(store, flow.repo, now, { evidenceRoot }); } catch { /* the next worker pass retries */ }
      return answer(checked.ok ? 200 : 409, inPlace ? { ok: checked.ok, said: checked.said } : { ok: checked.ok, said: checked.said, view: viewNow() });
    }
    if (dir === null) return answer(409, { ok: false, said: "Webhook secrets are kept on the console's computer." });
    if (verb === "renew") {
      const renewed = renewFlowHook(store, trigger, now, dir);
      return renewed.ok ? settle(renewed.said, { reveal: renewed.reveal }) : answer(409, { ok: false, said: renewed.message });
    }
    // A webhook's credentials change only on this secure panel, behind the password — never in chat (v126): a secret
    // pasted (Linear's, Sentry's, Vercel's), one made and shown once with a new address, or who signs its deliveries.
    if (!authenticateCredential(who, body.get("password") ?? "").ok) return answer(403, { ok: false, said: verb === "secret" ? "Enter your Toolroll password to save a secret." : "Enter your Toolroll password to change how this webhook is proved." });
    if (verb === "setup") {
      const made = setUpFlowHook(store, trigger, now, dir);
      return made.ok ? settle(made.said, { reveal: made.reveal }) : answer(409, { ok: false, said: made.message });
    }
    if (verb === "scope") {
      const scoped = setFlowHookScope(store, trigger, { project: body.get("project"), team: body.get("team") }, who.name, now);
      return scoped.ok ? settle(scoped.said) : answer(400, { ok: false, said: scoped.message });
    }
    if (verb === "sender") {
      const changed = changeFlowHookSender(store, trigger, body.get("sender"), who.name, now, dir);
      return changed.ok ? settle(changed.said) : answer(400, { ok: false, said: changed.message });
    }
    const saved = saveSigningSecret(store, trigger, body.get("secret") ?? "", now, dir);
    return saved.ok ? settle(saved.said) : answer(400, { ok: false, said: saved.message });
  };

  // ---- workflow recipes: changes ---------------------------------------------

  type RecipeStep = "prepare" | "preview" | "import" | "save" | "launch";
  const recipeAct = (step: RecipeStep) => async (ctx: HandlerContext): Promise<void> => {
    const { who, request, response, now, posted } = ctx;
    const body = readForm(posted, CONSOLE_FORMS.recipes);
    const project = projectOf(who, request);
    // A token's request is a machine's; a signed-in browser's is its person's.
    const machine = who.via !== "cookie";
    try {
      if (project === null || project === undefined || !visible(project)) throw new RecipeError("Open a project first.", 403);
      for (const field of ["repo", "projectRevision", "preview", "source", "sourceRevision", "document", "recipe", "recipeRevision", "purpose", "next"] as const) if (body.getAll(field).length > 1) throw new RecipeError(`Duplicated ${field} field.`);
      if (body.get("repo") !== project || (who.via === "cookie" && body.get("projectRevision") !== String(who.session.projectRevision))) throw new RecipeError("The open project changed. Reopen this workflow in the intended project.", 409);
      const rootMode = !unscopedMode && ceiling.roots.length > 0;
      const decidedOn = identities.generation();
      if (rootMode) {
        // A mutation's target is resolved now, off the console's thread, and must still be the project it names.
        const resolved = await identities.resolveNow(project);
        if (resolved === "no-answer") throw new RecipeError("The project's folder didn't answer. It may be on a drive that's disconnected, or waiting on macOS. Try again in a moment.", 503);
        if (resolved !== project || !(await authorizedProject(liveCeiling(), resolved))) throw new RecipeError("The project is outside this server's access.", 403);
      }
      const rechecked = authorizeMutation(request, who, readForm(posted, CONSOLE_FORMS.mutationGuard));
      if (rechecked !== null) throw new RecipeError(rechecked.message, rechecked.status);
      if (projectOf(who, request) !== project) throw new RecipeError("The open project changed. Preview the intended project again.", 409);
      // An identity that changed during the awaits above undoes what they proved.
      if (identities.generation() !== decidedOn) throw new RecipeError("A project folder changed while this was being checked. Try again.", 409);
      const revision = who.via === "cookie" ? who.session.projectRevision : 0;
      if (step === "prepare") {
        const id = body.get("recipe") ?? "", version = body.get("recipeRevision") ?? "";
        if (!/^[1-9][0-9]{0,8}$/.test(version)) throw new RecipeError("Choose a valid workflow version.");
        const recipe = findRecipe(store, who.name, project, id, Number(version));
        if (recipe === null || recipe.repo === null) throw new RecipeError("This workflow is not available in this project.", 404);
        try {
          const preview = prepareRecipeRun(store, who.name, project, id, Number(version), recipeAnswersFromForm(body.sent), now, machine);
          return redirect(response, `/recipes/preview?preview=${preview.token}`);
        } catch (error) {
          if (!(error instanceof RecipeError)) throw error;
          return sendScreen(response, error.status, { title: "Use workflow", body: html``, chrome: chromeFor(project, "flows"), workspace: { view: recipeRunViewData(recipe, project, revision, error.message, body.sent) } });
        }
      }
      if (step === "import") {
        const document = importRecipe(body.get("document") ?? "");
        return sendScreen(response, 200, { title: "Imported workflow", body: html``, chrome: chromeFor(project, "flows"), workspace: { view: recipeEditorViewData({ id: "imported", revision: 1, repo: project, document, digest: "", author: who.name }, project, revision, null, undefined, true, "") } });
      }
      if (step === "preview") {
        const purpose = body.get("purpose") ?? "workflow";
        if (!["recipe", "workflow"].includes(purpose)) throw new RecipeError("Choose whether to save or start this workflow.");
        const posted = body.get("source") ?? "custom", previous = body.get("preview");
        const copied = /^(own-copy|task-copy)-(\d+)$/.exec(posted);
        const { source, agent } = editedSource(store, who.name, project, { preview: previous, source: copied?.[1] ?? posted }, now);
        const sourceVersion = body.get("sourceRevision") ?? "1";
        if (!/^[1-9][0-9]{0,8}$/.test(sourceVersion)) throw new RecipeError("Choose a valid workflow version.");
        const original = ["custom", "imported", "task-copy", "own-copy"].includes(source) ? null : findRecipe(store, who.name, project, source, Number(sourceVersion));
        if (original === null && !["custom", "imported", "task-copy", "own-copy"].includes(source)) throw new RecipeError("That workflow version is not available in this project.", 404);
        let document;
        try { document = recipeFromForm(body.sent); }
        catch (error) {
          if (!(error instanceof RecipeError)) throw error;
          const fallback = original ?? { ...starterRecipes().find(one => one.id === "small-feature")!, id: posted };
          return sendScreen(response, error.status, { title: "Customize workflow", body: html``, chrome: chromeFor(project, "flows"), workspace: { view: recipeEditorViewData(fallback, project, revision, error.message, body.sent, purpose === "recipe", body.get("preview")) } });
        }
        const preview = store.transact(() => {
          const made = createWorkflowPreview(store, who.name, project, document, source, now, machine || agent);
          const ref = copied ? Number(copied[2]) : previous && /^[a-f0-9]{32}$/.test(previous) ? store.serviceCursor(`lesson-copy:${previous}`) : 0;
          if (ref && store.refForId(ref)?.repo === project) store.setServiceCursor(`lesson-copy:${made.token}`, ref, now);
          return made;
        });
        return redirect(response, `/recipes/preview?preview=${preview.token}${purpose === "recipe" || document.version === 2 ? "&purpose=recipe" : ""}`);
      }
      const token = body.get("preview") ?? "";
      if (step === "save") {
        if (body.has("next") && body.get("next") !== "use") throw new RecipeError("Choose a valid workflow destination.");
        const saved = saveWorkflowRecipe(store, who.name, project, token, now, machine);
        return redirect(response, body.get("next") === "use" ? `/recipes/run?recipe=${saved.id}&revision=${saved.revision}&saved=1` : `/recipes/preview?preview=${token}`);
      }
      const made = launchWorkflow(store, who.name, project, token, now, who.via === "cookie", machine);
      if (rootMode) store.upsertProject(project, projectName(project), now);
      if (made.taskId !== null) {
        const context = requestContext.getStore(); if (context !== undefined) context.createdTask = made.taskId;
      }
      return redirect(response, made.taskId === null ? `/flows/${made.flowId}` : taskHref(made.taskId));
    } catch (error) {
      if (error instanceof RecipeError) return refuse(response, who, error.status, error.message, "/recipes");
      throw error;
    }
  };

  const registrations = handlersOf("flows", {
    "flows.new": newFlowGallery,
    "flows.gallery": galleryTemplatePage,
    "flows.page": flowsPage,
    "engine.workflows": workflowsRead,
    "engine.workflow": workflowWrite,
    "engine.automations": automationsRead,
    "kits": kitsGallery,
    "kit.page": kitPage,
    "subagents": subagentsPage,
    "subagents.legacy": legacySubagentLink,
    "subagent.page": subagentPage,
    "subagent.soul-file": subagentSoulFile,
    "flow.insights": flowInsightsRead,
    "flow.run": flowRunRead,
    "flow.export": flowExportFile,
    "flow.page": flowPage,
    "recipes": recipeLibrary,
    "recipes.run": recipeScreen("run"),
    "recipes.start": recipeScreen("start"),
    "recipes.new": recipeScreen("new"),
    "recipes.edit": recipeScreen("edit"),
    "recipes.from-task": recipeScreen("from-task"),
    "recipes.preview": recipeScreen("preview"),
    "recipes.export": recipeScreen("export"),
    "recipes.other": recipeScreen("other"),
    "kit.setup": kitAct("setup"),
    "kit.sample": kitAct("sample"),
    "kit.github": kitAct("github"),
    "subagent.new": newSubagent,
    "subagent.soul": subagentAct("soul"),
    "subagent.state": subagentAct("state"),
    "subagent.note": subagentAct("note"),
    "subagent.settings": subagentAct("settings"),
    "subagent.summary": subagentAct("summary"),
    "subagent.tools": subagentAct("tools"),
    "subagent.memory": subagentAct("memory"),
    "subagent.routines": subagentAct("routines"),
    "subagent.week": subagentAct("week"),
    "subagent.answer": answerSubagentQuestionSend,
    "flows.gallery-create": createFromGallery,
    "flows.create": createFlow,
    "flows.example": createExampleFlow,
    "flows.import": importFlowFile,
    "flow.save": flowAct("save"),
    "flow.cards": flowAct("cards"),
    "flow.archive": flowAct("archive"),
    "flow.scripts": flowAct("scripts"),
    "flow.linear-key": flowAct("linear-key"),
    "flow.hooks-address": flowAct("hooks-address"),
    "flow.secrets": flowAct("secrets"),
    "flow.unattended": flowAct("unattended"),
    "flow.unattended-off": flowAct("unattended-off"),
    "flow.browser": flowAct("browser"),
    "flow.browser-off": flowAct("browser-off"),
    "flow.triggers": flowAct("triggers"),
    "flow.card.move": cardAct("move"),
    "flow.card.decide": cardAct("decide"),
    "flow.card.cancel": cardAct("cancel"),
    "flow.card.comment": cardAct("comment"),
    "flow.card.assign": cardAct("assign"),
    "flow.card.watch": cardAct("watch"),
    "flow.card.choose": cardAct("choose"),
    "flow.trigger.pause": triggerAct("pause"),
    "flow.trigger.resume": triggerAct("resume"),
    "flow.trigger.remove": triggerAct("remove"),
    "flow.trigger.check": triggerAct("check"),
    "flow.trigger.press": triggerAct("press"),
    "flow.trigger.renew": triggerAct("renew"),
    "flow.trigger.secret": triggerAct("secret"),
    "flow.trigger.setup": triggerAct("setup"),
    "flow.trigger.sender": triggerAct("sender"),
    "flow.trigger.scope": triggerAct("scope"),
    "flow.trigger.dropped": triggerAct("dropped"),
    "flow.trigger.share": triggerAct("share"),
    "flow.trigger.unshare": triggerAct("unshare"),
    "recipes.prepare-send": recipeAct("prepare"),
    "recipes.preview-send": recipeAct("preview"),
    "recipes.import-send": recipeAct("import"),
    "recipes.save-send": recipeAct("save"),
    "recipes.launch-send": recipeAct("launch"),
  });
  return { registrations, sendGalleryUse };
}

function galleryMainPath(definition: FlowDefinition): FlowStage[] {
  const byId = new Map(definition.stages.map(one => [one.id, one]));
  const path: FlowStage[] = [];
  for (let at = byId.get(definition.start); at !== undefined && at.kind !== "done" && !path.includes(at);) {
    path.push(at);
    const ways = [...(at.sort?.answers.map(one => one.to) ?? []), ...choiceTargets(at), at.next, ...(at.routes?.map(one => one.to) ?? [])].map(id => id === null ? undefined : byId.get(id));
    if (at.kind === "check") ways.push(at.onFail === null ? undefined : byId.get(at.onFail));
    at = at.kind === "check" ? ways.find(one => one !== undefined && one.kind !== "done") : ways.find(one => one !== undefined);
  }
  return path;
}

function galleryStepsData(definition: FlowDefinition): { name: string; highlight: boolean }[] {
  return galleryMainPath(definition).map(one => ({
    name: one.kind === "choose" ? "You choose" : one.kind === "approval" ? "You approve" : one.kind === "send" ? "Sent to you" : one.title,
    highlight: one.kind === "choose" || one.kind === "approval",
  }));
}

function galleryNeedsWords(template: GalleryTemplate): string {
  return template.needs.length > 0 ? `Needs ${template.needs.join(", ")}` : (template.tools ?? []).length > 0 ? "" : "Nothing to connect";
}

export function galleryUseViewData(input: {
  template: GalleryTemplate; projects: readonly string[]; repo: string; answers: GalleryAnswers; name: string;
  preview: GalleryPreview | null; problem: string | null; diagram: FlowDefinition; tools: readonly GalleryTool[];
  said: string | null; canAct: boolean;
}): BrowserGalleryUseView {
  const { template } = input;
  return {
    kind: "gallery-use",
    template: {
      id: template.id,
      name: template.name,
      promise: template.promise,
      asks: template.asks.map(ask => ({
        key: ask.key,
        label: ask.label,
        ...(ask.hint === undefined ? {} : { hint: ask.hint }),
        value: input.answers[ask.key] ?? ask.default,
        ...(ask.key === "outdated" ? { options: Object.entries(OUTDATED_COMMANDS).map(([value, cmd]) => ({ value, label: cmd.label })) } : {}),
      })),
    },
    projects: input.projects.map(path => ({ path, name: projectName(path) })),
    repo: input.repo,
    name: input.name,
    steps: galleryStepsData(input.diagram),
    needsWords: galleryNeedsWords(template),
    tools: input.tools.map(t => ({ id: t.id, label: t.label, state: t.state, zones: [...t.zones] })),
    sendResult: { show: !sendsAlready(template), key: SEND_RESULT.key, title: SEND_RESULT.title, checked: input.answers[SEND_RESULT.key] === "yes" },
    preview: input.preview === null ? null : {
      digest: input.preview.digest,
      does: [...input.preview.built.does],
      never: input.preview.built.never,
      startsFrom: [...input.preview.startsFrom],
      steps: input.preview.steps.map(one => one.replace(/^\d+\.\s/, "")),
      anyone: galleryAdmitsAnyone(template),
    },
    problem: input.problem,
    said: input.said,
    canAct: input.canAct,
  };
}

export function newFlowViewData(input: {
  store: Store;
  repo: string | null;
  projects: { path: string; name: string }[];
  canUse: boolean;
  group: string;
  connections: readonly { id: string; state: import("../tool-connection.js").ConnectionState | "open" | "taken" }[] | null;
  ask: { value: string; error: string | null };
  recipes: BrowserNewFlowView["recipes"];
  starters: BrowserNewFlowView["starters"];
  said: string | null;
  problem: string | null;
}): BrowserNewFlowView {
  const validGroups = new Set(["all", ...GALLERY_GROUPS.map(g => g.id), "kits", "recipes", "starters"]);
  const groupKey = validGroups.has(input.group) ? input.group : "all";
  const repoSuffix = input.repo === null ? "" : `?repo=${encodeURIComponent(input.repo)}`;
  return {
    kind: "new-flow",
    repo: input.repo,
    projects: input.projects,
    canUse: input.canUse,
    group: groupKey,
    ask: input.ask,
    said: input.said,
    problem: input.problem,
    templateGroups: GALLERY_GROUPS.map(g => ({
      id: g.id,
      label: g.label,
      rows: GALLERY.filter(t => t.group === g.id).map(t => {
        const def = galleryDiagram(t);
        return {
          id: t.id,
          name: t.name,
          promise: t.promise,
          href: input.canUse ? `/flows/new/${t.id}${repoSuffix}` : null,
          steps: galleryStepsData(def),
          tools: galleryToolsOf(t, def, input.repo === null ? null : input.connections).map(tool => ({ id: tool.id, label: tool.label, state: tool.state })),
          needsWords: galleryNeedsWords(t),
        };
      }),
    })),
    kits: KITS.map(kit => {
      const here = input.repo !== null && kitInstalled(input.store, kit, input.repo) !== null;
      const tmpl = SUBAGENT_TEMPLATES.find(one => one.id === kit.subagent.template);
      const subagentWords = tmpl === undefined ? kit.subagent.handle : tmpl.label.toLowerCase();
      const agentName = kit.subagent.handle.charAt(0).toUpperCase() + kit.subagent.handle.slice(1);
      return {
        id: kit.id,
        name: kit.name,
        promise: kit.promise,
        line: `${agentName} (${subagentWords}) and the ${kit.flowName} flow${kit.tools.length === 0 ? "" : ` · works with ${kit.tools.map(one => one.label).join(" and ")}`}`,
        href: input.repo === null ? null : `/kits/${kit.id}?repo=${encodeURIComponent(input.repo)}`,
        actionLabel: here ? "Open" : "Set it up",
      };
    }),
    recipes: input.recipes,
    starters: input.starters,
    blankHref: input.canUse && groupKey === "all" ? `/flows/new/${BLANK.id}${repoSuffix}` : null,
  };
}

function nextTriggerWords(at: string, now: Date): string {
  const minutes = Math.max(0, Math.round((Date.parse(at) - now.getTime()) / 60_000));
  if (!Number.isFinite(minutes) || minutes < 1) return "now";
  if (minutes < 60) return `in ${minutes} min`;
  const hours = Math.round(minutes / 60);
  return hours < 24 ? `in ${hours} h` : `in ${Math.round(hours / 24)} day${Math.round(hours / 24) === 1 ? "" : "s"}`;
}

function flowsListViewData(
  store: Store,
  viewer: string,
  flows: readonly FlowRow[],
  projects: readonly string[],
  canCreate: boolean,
  problem: string | null,
  filter: string | null,
  now: Date,
): BrowserFlowsListView {
  const scope = filter !== null && projects.includes(filter) ? filter : null;
  const shown = flows.filter(one => (scope === null || one.repo === scope) && seesFlow(one, viewer));
  const showProject = scope === null && projects.length > 1;
  const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;
  const grouped = new Map<AutomationGroup, FlowsListRow[]>([["needs", []], ["running", []], ["on", []], ["paused", []]]);

  for (const flow of shown) {
    const { automation: facts, firstWaiting, button, active } = automationFacts(store, flow, now, viewer);
    const { trouble, starts, waiting } = facts;
    const next = active.map(one => one.nextAt).filter((one): one is string => one !== null).sort()[0];
    const nextWords = next !== undefined && active.length > 0 && waiting === 0 ? `Next ${nextTriggerWords(next, now)}` : null;
    const start = button !== undefined && canCreate ? { label: button.label, href: `/flows/${flow.id}?start=${button.id}` } : null;
    const tail = trouble === null ? "" : ` · ${trouble}`;
    const base = { id: flow.id, href: `/flows/${flow.id}`, name: flow.name, projectName: showProject ? projectName(flow.repo) : null, nextWords };

    if (facts.group === "needs" && firstWaiting !== null) {
      const first = firstWaiting.card;
      const what = firstWaiting.kind === "skill" ? "answers" : "decision";
      const said = waiting === 1 ? `${first.title} waits for your ${what}` : `${plural(waiting, "card")} wait for your ${what}`;
      grouped.get("needs")!.push({
        ...base,
        chip: { label: firstWaiting.kind === "choose" ? "Choose" : firstWaiting.kind === "skill" ? "Answer" : "Approve", tone: "ask", dot: true },
        desc: `${starts} · ${said}${tail}`,
        wait: true,
        action: { label: "Review", href: `/flows/${flow.id}?card=${first.id}` },
      });
    } else if (facts.group === "running") {
      grouped.get("running")!.push({
        ...base,
        chip: { label: "Working", tone: "running", dot: true },
        desc: `${starts} · ${plural(facts.inProgress, "card")} in progress${tail}`,
        wait: false,
        action: start,
      });
    } else if (facts.group === "on") {
      const failing = active.find(one => one.failures > 0);
      const last = active.filter(one => one.lastAt !== null).sort((a, b) => (b.lastAt ?? "").localeCompare(a.lastAt ?? ""))[0];
      const chipNow = failing !== undefined || trouble !== null
        ? { label: "Problem", tone: "failed" as const, dot: true }
        : last === undefined
          ? { label: "Not run yet", tone: "" as const, dot: false }
          : { label: "Finished", tone: "finished" as const, dot: true };
      const lastWords = failing !== undefined
        ? `last check failed ${agoWords(failing.lastAt ?? failing.updatedAt, now)}${failing.lastOutcome ? `: ${failing.lastOutcome}` : ""}`
        : last === undefined ? "not run yet" : `last ran ${agoWords(last.lastAt!, now)}${last.lastOutcome ? `: ${last.lastOutcome}` : ""}`;
      grouped.get("on")!.push({
        ...base,
        chip: chipNow,
        desc: `${starts} · ${lastWords}${tail}`,
        wait: false,
        action: start,
      });
    } else {
      const paused = facts.triggers.length > 0;
      grouped.get("paused")!.push({
        ...base,
        chip: { label: paused ? "Paused" : "Off", tone: "", dot: false },
        desc: paused ? `${starts} · paused${tail}` : `${starts} · nothing starts it on its own${tail}`,
        wait: false,
        action: null,
      });
    }
  }

  const groupLabels: ReadonlyArray<readonly [AutomationGroup, string]> = [["needs", "Needs you"], ["running", "Running"], ["on", "Turned on"], ["paused", "Paused"]];
  return {
    kind: "flows-list",
    canCreate,
    scope,
    projects: projects.map(path => ({ path, name: projectName(path) })),
    problem,
    groups: groupLabels.map(([key, label]) => ({ key, label, rows: grouped.get(key)! })).filter(g => g.rows.length > 0),
    totalFlows: flows.length,
    maxFileBytes: FLOW_FILE_MAX_BYTES,
  };
}

function flowImportViewData(input: {
  plan: FlowImportPlan | null;
  file: FlowFile;
  document: string;
  repo: string;
  values: Record<string, string>;
  previewed: string;
  problem: string | null;
}): BrowserFlowImportView {
  const { plan, file } = input;
  return {
    kind: "flow-import",
    fileName: file.name,
    repo: input.repo,
    projectName: projectName(input.repo),
    document: input.document,
    previewed: input.previewed,
    problem: input.problem,
    parameters: file.parameters.map(one => ({
      id: one.id,
      about: one.about,
      optional: one.optional === true,
      value: input.values[one.id] ?? plan?.values[one.id] ?? one.default ?? "",
    })),
    plan: plan === null ? null : {
      about: plan.parts.about,
      steps: [...plan.parts.steps],
      triggers: [...plan.parts.triggers],
      scripts: plan.scripts.add.map((one, index) => ({ text: plan.parts.scripts[index] ?? "", body: one.body ?? null })),
      kept: [...plan.parts.kept],
      notes: [...plan.parts.notes, ...(plan.parts.needs === null ? [] : [plan.parts.needs])],
    },
  };
}

function kitViewData(
  store: Store,
  kit: Kit,
  repo: string,
  dir: string | null,
  canSetUp: boolean,
  notice: { said: string | null; problem: string | null },
): BrowserKitView {
  const tmpl = SUBAGENT_TEMPLATES.find(one => one.id === kit.subagent.template);
  const subagentWords = tmpl === undefined ? kit.subagent.handle : tmpl.label.toLowerCase();
  const agentName = kit.subagent.handle.charAt(0).toUpperCase() + kit.subagent.handle.slice(1);
  return {
    kind: "kit",
    kit: {
      id: kit.id,
      name: kit.name,
      promise: kit.promise,
      flowName: kit.flowName,
      agentDesc: `${agentName} (${subagentWords})`,
      toolsWords: kit.tools.length === 0 ? null : kit.tools.map(one => one.label).join(" and "),
    },
    repo,
    projectName: projectName(repo),
    backHref: `/flows/new?group=kits&repo=${encodeURIComponent(repo)}`,
    installed: kitInstalled(store, kit, repo) !== null,
    canSetUp,
    said: notice.said,
    problem: notice.problem,
    steps: kitChecklist(store, kit, repo, dir).map(step => ({
      id: step.id,
      said: step.said,
      done: step.done,
      href: step.href,
      action: step.action ?? null,
    })),
  };
}

function subagentsListViewData(
  store: Store,
  mates: readonly SubagentRow[],
  projects: readonly string[],
  canCreate: boolean,
  notice: { said: string | null; problem: string | null; adding: boolean },
): BrowserSubagentsListView {
  const day = new Date();
  day.setHours(0, 0, 0, 0);
  const startDay = day.toISOString();
  return {
    kind: "subagents",
    mates: mates.map(mate => ({
      id: mate.id,
      handle: mate.handle,
      label: labelOf(mate),
      projectName: projectName(mate.repo),
      state: mate.state === "active" ? "active" : "paused",
      today: store.subagentTurnsSince(mate.id, startDay),
      openQuestions: store.openSubagentQuestions([mate.id]).length,
    })),
    projects: projects.map(path => ({ path, name: projectName(path) })),
    canCreate,
    adding: notice.adding,
    templates: SUBAGENT_TEMPLATES.map(one => ({ id: one.id, label: one.label, about: one.about })),
    said: notice.said,
    problem: notice.problem,
  };
}

function subagentDetailViewData(
  store: Store,
  mate: SubagentRow,
  viewer: string,
  canManage: boolean,
  approvers: readonly string[],
  notice: { said?: string | null; problem?: string | null; soulDraft?: string | null; backupDraft?: string | null; query?: string | null },
): BrowserSubagentDetailView {
  const day = new Date();
  day.setHours(0, 0, 0, 0);
  const startDay = day.toISOString();
  const versions = store.subagentVersions(mate.id);
  const latest = versions[0];
  const week = weekOf(store, mate, new Date());
  const tools = projectToolsOf(store, mate.repo);
  const grants = store.subagentGrants(mate.id);
  const desk = deskOf(store, mate);
  const routines = routinesOf(store, mate);
  const allMemories = store.subagentMemories(mate.id, { limit: 500 });
  const query = notice.query ?? null;
  const shownMemories = query === null || query.trim() === "" ? allMemories.slice(0, 30) : searchMemories(store, mate, query);
  const events = [
    ...store.subagentEvents(mate.id, 40).filter(one => one.kind !== "note").map(one => ({ kind: one.kind as string, said: one.said, card: one.card, at: one.at })),
    ...store.subagentCallsOf(mate.id, 40).map(one => ({ kind: "call", said: `Used ${callWords(one.tool, one.action, one.input, 200)} · ${receiptWords(store, one)}`, card: one.card as number | null, at: one.createdAt })),
  ].sort((a, b) => b.at.localeCompare(a.at)).slice(0, 40);

  return {
    kind: "subagent",
    mate: {
      id: mate.id,
      handle: mate.handle,
      name: nameOf(mate),
      label: labelOf(mate),
      repo: mate.repo,
      projectName: projectName(mate.repo),
      state: mate.state === "active" ? "active" : "paused",
      manager: mate.manager,
      version: mate.version,
      soul: mate.soul,
      model: mate.model ?? "default",
      dailyTurns: mate.dailyTurns,
      codexBackupModel: mate.codexBackupModel,
    },
    canManage,
    approvers: [...new Set([mate.manager, ...approvers])],
    models: [...SUBAGENT_MODELS],
    todaySummary: summaryOf(store, mate, startDay).said,
    localZone: localZone(),
    latestVersion: latest === undefined ? null : { savedBy: latest.savedBy, savedAt: latest.savedAt },
    questions: store.openSubagentQuestions([mate.id]).map(question => {
      const card = store.getFlowCard(question.card);
      const flow = card === null ? null : store.getFlow(card.flow);
      return {
        id: question.id,
        createdAt: question.createdAt,
        askedOf: question.askedOf,
        mine: question.askedOf === viewer,
        isSuggestion: question.suggestion !== null,
        card: card === null || flow === null ? null : { flowId: flow.id, cardId: card.id, title: card.title },
        question: question.question,
        options: question.options.map(one => ({ id: one.id, label: one.label })),
      };
    }),
    week: {
      summary: weekWords(mate, week),
      overrides: week.overrides.map(one => ({ said: one.said, href: one.href, at: one.at })),
      undoable: week.undoable.map(one => ({ call: one.call, words: one.words, at: one.at, href: one.href, undo: one.undo })),
    },
    zones: zonesOf(store, mate).map(one => ({ flowId: one.flow, flowName: one.flowName, kind: one.kind, title: one.title })),
    tools: {
      toolsPageHref: `/settings/tools?repo=${encodeURIComponent(mate.repo)}`,
      grants: grants.map(grant => ({
        tool: grant.tool,
        gone: !tools.some(one => one.name === grant.tool),
        hasUndo: grant.actions.some(one => !one.readOnly),
        actions: grant.actions.map(action => {
          const rule = grant.rules[action.name] ?? defaultRule(action);
          const use = rule.use === "free" && rule.limit !== undefined ? "limit" : rule.use;
          return {
            name: action.name,
            about: action.about,
            use,
            words: rule.use === "never" ? "Never" : rule.use === "ask" ? "Ask first" : rule.limit === undefined ? "Do it" : `Do it up to ${rule.limit.field} ${rule.limit.over}, ask first above`,
            numbers: numberFields(action),
            limitField: rule.limit?.field ?? null,
            limitOver: rule.limit === undefined ? "" : String(rule.limit.over),
            readOnly: action.readOnly,
            undo: rule.undo ?? "",
          };
        }),
      })),
      ungranted: tools.filter(one => !grants.some(grant => grant.tool === one.name)).map(one => ({ name: one.name, about: one.spec.about.slice(0, 80) })),
    },
    desk: {
      deskFlowId: desk?.id ?? null,
      routines: routines.map(one => {
        const parsed = parseSchedule(one.schedule);
        return {
          id: one.id,
          scheduleWords: parsed === null ? one.schedule : describeSchedule(parsed),
          text: one.text,
          state: one.state,
          nextAt: one.nextAt,
          lastAt: one.lastAt,
          lastOutcome: one.lastOutcome,
        };
      }),
    },
    memory: {
      maxChars: MEMORY_CHARS,
      query,
      olderCount: query === null ? Math.max(0, allMemories.length - shownMemories.length) : 0,
      items: shownMemories.map(one => {
        const card = one.card === null ? null : store.getFlowCard(one.card);
        return {
          id: one.id,
          source: one.source,
          text: one.text,
          createdBy: one.createdBy,
          updatedAt: one.updatedAt,
          card: card === null ? null : { flowId: card.flow, id: card.id, title: card.title.slice(0, 60) },
        };
      }),
    },
    events: events.map(one => {
      const card = one.card === null ? null : store.getFlowCard(one.card);
      return { kind: one.kind, said: one.said, at: one.at, cardHref: card === null ? null : `/flows/${card.flow}?card=${card.id}` };
    }),
    said: notice.said ?? null,
    problem: notice.problem ?? null,
    soulDraft: notice.soulDraft ?? null,
    backupDraft: notice.backupDraft ?? null,
  };
}

function recipeRunViewData(
  recipe: Recipe,
  repo: string,
  projectRevision: number,
  problem: string | null = null,
  values?: URLSearchParams,
  saved = false,
): BrowserRecipeRunView {
  const d = recipe.document;
  const inputs = d.version === 2 ? d.inputs : [];
  return {
    kind: "recipe-run",
    recipe: {
      id: recipe.id,
      revision: recipe.revision,
      name: d.name,
      description: d.description,
      goal: d.goal,
      outOfScope: d.outOfScope,
      touches: [...d.touches],
      acceptanceStatements: d.acceptance.map(one => one.statement),
      schedule: d.schedule,
    },
    repo,
    projectRevision,
    saved,
    problem,
    inputs: inputs.map(input => ({ key: input.key, label: input.label, value: values?.get(`answer-${input.key}`) ?? input.defaultValue ?? "" })),
  };
}

function recipeEditorViewData(
  recipe: Recipe,
  repo: string,
  projectRevision: number,
  problem: string | null,
  values: URLSearchParams | undefined,
  creator: boolean,
  /** The preview it was opened on ("" for none), or null when an older page didn't say. */
  preview: string | null,
): BrowserRecipeEditorView {
  const d = recipe.document;
  const value = (name: string, fallback: string) => values?.get(name) ?? fallback;
  const parsed = d.schedule === null ? null : parseSchedule(d.schedule);
  const schedFields: Record<string, string> = values?.has("repeat") ? Object.fromEntries(values) : parsed === null ? {} : scheduleFields(parsed);
  const repeatRaw = schedFields.repeat ?? "daily";
  const repeat: "daily" | "weekly" | "custom" = repeatRaw === "weekly" ? "weekly" : repeatRaw === "custom" ? "custom" : "daily";
  const unitRaw = schedFields["interval-unit"] ?? "minutes";
  const intervalUnit: "minutes" | "hours" | "days" = unitRaw === "hours" ? "hours" : unitRaw === "days" ? "days" : "minutes";

  const criteriaCount = values
    ? Math.min(ACCEPTANCE_LIMITS.criteria, Math.max(d.acceptance.length + 1, ...[...values.keys()].map(key => Number(/^criterion-(\d+)-statement$/.exec(key)?.[1] ?? -1) + 1)))
    : Math.min(ACCEPTANCE_LIMITS.criteria, d.acceptance.length + 1);
  const criteria = Array.from({ length: criteriaCount }, (_, i) => {
    const prefix = `criterion-${i}-`;
    const c = d.acceptance[i];
    return {
      id: value(`${prefix}id`, c?.id ?? `c${i + 1}`),
      statement: value(`${prefix}statement`, c?.statement ?? ""),
      evidence: values ? values.getAll(`${prefix}evidence`) : c?.evidence ?? ["check"],
      how: value(`${prefix}how`, c?.how ?? ""),
    };
  });

  const docInputs = d.version === 2 ? d.inputs : [];
  const submittedInputs = values ? [...values.keys()].filter(key => /^input-[0-7]-/.test(key)).map(key => Number(key.split("-")[1]) + 1) : [];
  const questionsCount = Math.min(RECIPE_INPUT_LIMIT, Math.max(1, docInputs.length, ...submittedInputs));
  const questions = Array.from({ length: questionsCount }, (_, i) => ({
    key: value(`input-${i}-key`, docInputs[i]?.key ?? ""),
    label: value(`input-${i}-label`, docInputs[i]?.label ?? ""),
    defaultValue: value(`input-${i}-default`, docInputs[i]?.defaultValue ?? ""),
  }));

  return {
    kind: "recipe-editor",
    creator,
    repo,
    projectName: projectName(repo),
    projectRevision,
    problem,
    source: recipe.id,
    sourceRevision: recipe.revision,
    preview,
    sourceFormat: value("sourceFormat", String(d.version)),
    initial: {
      name: value("name", d.name),
      description: value("description", d.description),
      goal: value("goal", d.goal),
      not: value("not", d.outOfScope ?? ""),
      touches: value("touches", d.touches.join("\n")),
      deliverable: value("deliverable", d.deliverable) === "report" ? "report" : "branch",
      planning: (["auto", "required", "skip"].includes(value("planning", d.planning)) ? value("planning", d.planning) : "auto") as "auto" | "required" | "skip",
      cadence: value("cadence", d.schedule === null ? "once" : "repeat") === "repeat" ? "repeat" : "once",
      repeat,
      time: schedFields.time ?? "09:00",
      weekday: schedFields.weekday ?? "1",
      interval: schedFields.interval ?? "60",
      intervalUnit,
      timezone: schedFields.timezone ?? "UTC",
      ceiling: value("ceiling", d.costCeilingUsd === null ? "" : String(d.costCeilingUsd)),
      criteria,
      questions,
    },
    maxTextChars: TASK_TEXT_LIMITS.text,
    maxCriteria: ACCEPTANCE_LIMITS.criteria,
    maxQuestions: RECIPE_INPUT_LIMIT,
  };
}

function recipePreviewViewData(
  preview: WorkflowPreview,
  projectRevision: number,
  mode: "recipe" | "workflow",
  readiness: { title: string; detail: string; href?: string }[],
  auto: boolean,
  now: Date,
): BrowserRecipePreviewView {
  const d = preview.document;
  return {
    kind: "recipe-preview",
    mode,
    token: preview.token,
    repo: preview.repo,
    projectRevision,
    document: {
      name: d.name,
      description: d.description,
      goal: d.goal,
      outOfScope: d.outOfScope,
      touches: [...d.touches],
      acceptance: d.acceptance.map(c => ({ statement: c.statement, evidence: [...c.evidence], how: c.how })),
      deliverable: d.deliverable,
      planning: d.planning,
      schedule: d.schedule,
      costCeilingUsd: d.costCeilingUsd,
    },
    inputs: d.version === 2 ? d.inputs.map(one => ({ key: one.key, label: one.label, defaultValue: one.defaultValue })) : [],
    saved: preview.savedId ? { id: preview.savedId, revision: preview.savedRevision! } : null,
    targetHref: preview.taskId === null ? (preview.flowId === null ? null : `/flows/${preview.flowId}`) : taskHref(preview.taskId),
    steps: workflowSteps(d),
    readiness,
    scheduleWords: recipeScheduleWords(d, now),
    auto,
  };
}
