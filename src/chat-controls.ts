import { taskLinkOf } from "./task-link.js";

/** Fixed destinations only. A model cannot supply a URL or an executable action.
 * These open the existing authenticated controls, never grant their authority.
 */
export const CHAT_CONTROLS = {
  task: { label: "Open task", target: "task" },
  approval: { label: "Review & start", target: "task" },
  // A link to the plan: it says where it goes, never the approval itself.
  planning: { label: "Review plan", target: "task" },
  recovery: { label: "Review recovery options", target: "task" },
  cancel: { label: "Cancel task", target: "task" },
  result: { label: "Open result", target: "task" },
  // A task's findings, failed checks and evidence: closing a finding and starting a repair happen there.
  findings: { label: "Open findings", target: "task" },
  acceptance: { label: "Inspect result", target: "task" },
  publish: { label: "Review publication", target: "task" },
  projects: { label: "Manage projects", href: "/projects" },
  flows: { label: "Open flows", href: "/flows" },
  recipes: { label: "Browse workflows", href: "/recipes" },
  workers: { label: "Manage computers", href: "/settings/computers?section=builders" },
  slack: { label: "Manage Slack", href: "/settings/slack" },
  discord: { label: "Manage Discord", href: "/settings/discord" },
  // Settings → Lead: the lead's name and persona, changed there by its person.
  lead: { label: "Name your lead", href: "/settings/lead" },
  integrations: { label: "Set up integrations", href: "/settings/integrations" },
  settings: { label: "Open settings", href: "/settings" },
  phoneTerminals: { label: "Review iPhone terminal access on Mac", href: "/settings/phone#phone-devices" },
  appearance: { label: "Open Appearance", href: "/settings/general?section=appearance" },
  appFolders: { label: "Review app folder protection", href: "/settings/storage#app-folders" },
  permissions: { label: "Review permissions", href: "/settings" },
  providers: { label: "Connect an agent", href: "/settings/agents#providers" },
  skills: { label: "Manage skills", href: "/settings/skills" },
  tools: { label: "Manage tools", href: "/settings/tools" },
  knowledge: { label: "Edit project knowledge", href: "/settings/knowledge" },
  learning: { label: "Review learning history", href: "/settings/learning" },
  turbo: { label: "Review Turbo mode", href: "/settings/project#turbo" },
  mode: { label: "Review automatic approvals", href: "/mode" },
  // Settings → Approvals and safety: Finish green results automatically (auto-finish.ts), changed there by an approver.
  computerUse: { label: "Review computer use", href: "/settings/approval#computer-use" },
  fastApprovals: { label: "Review Fast approvals", href: "/settings/approval#fast-approvals" },
  autoFinish: { label: "Review automatic finishing", href: "/settings/approval#auto-finish" },
  // Sprint 8: allowed providers, models and tools, and the permission ceiling. Changed there, with a password.
  policy: { label: "Review organisation policy", href: "/settings/policy" },
} as const;
export type ChatControl = keyof typeof CHAT_CONTROLS;
export function isChatControl(value: unknown): value is ChatControl {
  return typeof value === "string" && Object.hasOwn(CHAT_CONTROLS, value);
}
/** The exact recorded result of one execution, opened on its task page (task-link.ts, the one result view): the task
 * names the execution, the run names the result, and the tab names what to read first. Never the latest run. */
export type ChatResultTab = "summary" | "checks" | "changes";
export function chatResultHref(task: string, run: number, tab: ChatResultTab = "summary"): string {
  return taskLinkOf({ task, run, section: tab });
}
export function chatControlHref(control: ChatControl, task: string, run?: unknown, project?: unknown): string {
  const entry = CHAT_CONTROLS[control];
  if (control === "turbo" && typeof project === "string" && project) return "/settings/project?repo=" + encodeURIComponent(project) + "#turbo";
  if (control === "computerUse" && typeof project === "string" && project) return "/settings/approval?repo=" + encodeURIComponent(project) + "#computer-use";
  if (control === "skills" || control === "tools") return CHAT_CONTROLS[control].href + (typeof project === "string" && project ? "?repo=" + encodeURIComponent(project) : "");
  if ("href" in entry) return entry.href;
  // The acceptance: the result's checks, at its decision (the one address names the place, so it reads "Inspect result").
  if (control === "acceptance") return taskLinkOf({ task, run: Number.isSafeInteger(run) && Number(run) > 0 ? Number(run) : null, section: "checks", anchor: "result-decision" });
  if (control === "result" && Number.isSafeInteger(run) && Number(run) > 0) return chatResultHref(task, Number(run));
  const base = "/chat?task=" + encodeURIComponent(task);
  // Task details owns cancel, retry, publication and other dedicated ceremonies.
  if (control === "cancel" || control === "recovery" || control === "publish") return taskLinkOf({ task });
  if (control === "findings") return taskLinkOf({ task, anchor: "findings" });
  return base + (control === "approval" || control === "planning" ? "#task-chat-action" : "");
}
