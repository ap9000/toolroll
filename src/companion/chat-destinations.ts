import { CHAT_CONTROLS, chatResultHref } from "../chat-controls.js";
import type { ChatCard } from "../contracts/chat-card.js";
import { seesFlow } from "../flow-visible.js";
import type { Run, Store } from "../store.js";
import { workflowProject } from "../workflow-edit.js";

const pages = {
  [CHAT_CONTROLS.settings.href]: "settings",
  [CHAT_CONTROLS.appearance.href]: "appearance",
  [CHAT_CONTROLS.lead.href]: "lead",
  [CHAT_CONTROLS.projects.href]: "projects",
  [CHAT_CONTROLS.providers.href]: "agents",
  [CHAT_CONTROLS.fastApprovals.href]: "approvals",
  [CHAT_CONTROLS.phoneTerminals.href]: "terminals",
  [CHAT_CONTROLS.flows.href]: "workflows",
  [CHAT_CONTROLS.recipes.href]: "workflows",
} as const;

export type PhoneDestination =
  | { screen: { name: typeof pages[keyof typeof pages] } }
  | { task: { id: string } }
  | { result: { task: string; run: number } }
  | { workflow: { project: string; id: number } }
  | { flowCard: { flow: number; card: number } };

// Match the original spelling, before any URL parser can discard a host, traversal or duplicate parameter.
export function chatDestinations(store: Store, repos: readonly string[], runVisible: (run: Run) => boolean, viewer: string | null = null) {
  function taskRef(id: unknown) {
    if (typeof id !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(id)) return null;
    const ref = store.lookupRef(id);
    return ref?.repo && repos.includes(ref.repo) ? ref : null;
  }

  function resolve(path: string): PhoneDestination | undefined {
    if (Object.hasOwn(pages, path)) return { screen: { name: pages[path as keyof typeof pages] } };
    const flow = /^\/flows\/([1-9]\d{0,9})(?:\?card=([1-9]\d{0,9}))?$/.exec(path);
    if (flow) {
      const row = store.getFlow(Number(flow[1]));
      if (!row || row.state !== "active" || !repos.includes(row.repo) || !seesFlow(row, viewer)) return;
      if (!flow[2]) return { workflow: { project: workflowProject(row.repo), id: row.id } };
      const card = store.getFlowCard(Number(flow[2]));
      if (card?.flow === row.id) return { flowCard: { flow: row.id, card: card.id } };
      return;
    }

    const question = /^\/d\/([1-9]\d{0,14})$/.exec(path);
    if (question) {
      const decision = store.getDecision(Number(question[1]));
      const run = decision && store.getRun(decision.run);
      const ref = run && runVisible(run) && taskRef(store.externalIdFor(run.taskRef));
      if (ref && ref.id === run.taskRef) return { task: { id: ref.externalId } };
      return;
    }

    const result = /^\/t\/([^/?#]+)\?tab=result&run=([1-9]\d{0,14})(?:&section=(?:changes|checks)(?:#result-decision)?)?$/.exec(path);
    if (result) {
      const ref = taskRef(result[1]);
      const run = ref && store.getRun(Number(result[2]));
      if (run && run.taskRef === ref.id && run.finishedAt && (run.role === "builder" || run.role === "scout") && runVisible(run))
        return { result: { task: ref.externalId, run: run.id } };
      return;
    }

    const task = /^\/chat\?task=([^&#?]+)(?:#task-chat-action)?$/.exec(path)
      ?? /^\/t\/([^/?#]+)(?:#findings|\?decide=1|\?tab=result(?:&section=checks#result-decision)?|\?version=([^&#?]+)(?:#approve)?)?$/.exec(path);
    const ref = task && taskRef(task[1]);
    if (!ref) return;
    if (task[2] && task[2] !== ref.externalId) {
      const version = taskRef(task[2]);
      if (!version || version.repo !== ref.repo) return;
      const ancestry = store.revisionAncestryStatus(version.externalId);
      if (ancestry.problem || ancestry.chain.at(-1) !== ref.externalId) return;
      return { task: { id: version.externalId } };
    }
    return { task: { id: ref.externalId } };
  }

  // Information cards predate typed destinations. Older phones still need a local path for each surviving button.
  function legacyPath(target: PhoneDestination) {
    if ("screen" in target) return Object.keys(pages).find(path => pages[path as keyof typeof pages] === target.screen.name)!;
    if ("task" in target) return "/t/" + target.task.id;
    if ("result" in target) return chatResultHref(target.result.task, target.result.run);
    if ("workflow" in target) return "/flows/" + target.workflow.id;
    return "/flows/" + target.flowCard.flow + "?card=" + target.flowCard.card;
  }

  function information(card: ChatCard) {
    const targets: PhoneDestination[] = [];
    function link<T extends { path: string }>(button: T) {
      const target = resolve(button.path);
      if (!target) return [];
      targets.push(target);
      return [{ ...button, path: legacyPath(target) }];
    }
    const buttons = card.buttons.flatMap(link);
    const activity = card.activity && { ...card.activity };
    if (activity?.unblock) {
      const [unblock] = link(activity.unblock);
      if (unblock) activity.unblock = unblock;
      else delete activity.unblock;
    }
    return { card: { ...card, buttons, ...(activity ? { activity } : {}) }, ...(targets.length ? { targets } : {}) };
  }
  return { resolve, taskRef, information };
}
