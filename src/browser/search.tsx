import { DESTINATIONS, LEGACY } from "../commands/destinations.js";
import { projectChoices } from "../project-choices.js";
import { LIBRARY_LABEL } from "../contracts/library-types.js";
import type { BrowserWorkspace } from "../browser-workspace.js";
import type { ChipTone } from "../design/kit.js";

export { DESTINATIONS, LEGACY };

export type SearchEntry = { kind: "task" | "library" | "roadmap" | "project" | "chat" | "setting" | "page" | "action"; title: string; sub: string; href: string; chip?: { word: string; tone: ChipTone } | null; also?: string; legacy?: boolean; needs?: boolean };

const TONE: Record<string, ChipTone> = { attention: "needs", ready: "needs", live: "live", done: "done", problem: "failed", muted: "", neutral: "" };

/** Everything this page knows that Search can find. */
export function searchIndex(workspace: BrowserWorkspace): SearchEntry[] {
  const choices = projectChoices(workspace.projects);
  const project = (path: string | null) => path === null ? "" : choices.find(one => one.value === path)?.label ?? path.split(/[\\/]/).filter(Boolean).pop() ?? "";
  const roadmapItems: SearchEntry[] = workspace.view?.kind === "roadmap"
    ? workspace.view.board.columns.flatMap(col => col.items.map((item): SearchEntry => ({
        kind: "roadmap",
        title: item.title,
        sub: [item.id, col.name, item.projectName].filter(Boolean).join(" · "),
        href: `/roadmap/${item.id}`,
        chip: item.needsYou ? { word: "Needs you", tone: "needs" } : null,
        also: `${item.id} ${item.labels.map(l => `${l.k}=${l.v}`).join(" ")}`,
        needs: item.needsYou,
      })))
    : workspace.view?.kind === "roadmap-item"
      ? [{
          kind: "roadmap",
          title: workspace.view.detail.item.title,
          sub: [workspace.view.detail.item.id, workspace.view.detail.item.projectName].filter(Boolean).join(" · "),
          href: `/roadmap/${workspace.view.detail.item.id}`,
          chip: workspace.view.detail.item.needsYou ? { word: "Needs you", tone: "needs" } : null,
          also: workspace.view.detail.item.id,
          needs: workspace.view.detail.item.needsYou,
        }]
      : [];
  return [
    ...workspace.crew.map((item): SearchEntry => {
      const needs = TONE[item.tone] === "needs";
      return { kind: "task", title: item.title, sub: [project(item.project), item.label].filter(Boolean).join(" · "), href: item.resultHref ?? item.href,
        chip: { word: item.label, tone: needs ? "ask" : TONE[item.tone] ?? "" }, also: item.id, needs };
    }),
    ...roadmapItems,
    ...workspace.projects.map((one, i): SearchEntry => ({ kind: "project", title: choices[i]!.label, sub: "Project", href: one.href })),
    ...(workspace.chats ?? []).map((one): SearchEntry => ({ kind: "chat", title: one.title, sub: one.kind === "task" ? "Task chat" : "Project chat", href: one.href })),
    ...workspace.navigation.map((one): SearchEntry => ({ kind: "page", title: one.label, sub: "", href: one.href, also: one.href === "/agents" ? "computers builders live" : one.href === "/library" ? "canvas references files reports" : one.href === "/" ? "work tasks" : "" })),
    { kind: "page", title: "Chat with the lead", sub: "Chat", href: "/chat", also: "lead ask" },
    ...(workspace.sharedThreadsHref ? [{ kind: "page" as const, title: "Shared threads", sub: "Chat", href: workspace.sharedThreadsHref, also: "leads team chat conversations" }] : []),
    { kind: "page", title: "Projects", sub: "Manage projects", href: "/projects", also: "add repository open project" },
    ...(workspace.advanced === false ? [] : [
      { kind: "page" as const, title: "Flows", sub: "Agents", href: "/flows", also: "automation recipes" },
    ]),
    ...DESTINATIONS.map(([title, href, where, also]): SearchEntry => ({ kind: "setting", title, sub: where, href, ...(also ? { also } : {}) })),
    ...LEGACY.map(([title, href, now, also]): SearchEntry => ({ kind: "page", title, sub: `Now ${now}`, href, legacy: true, ...(also ? { also } : {}) })),
  ];
}

export const GROUP_NAMES: Record<SearchEntry["kind"], string> = { task: "Tasks", library: LIBRARY_LABEL, roadmap: "Roadmap", project: "Projects", chat: "Chats", setting: "Settings", page: "Go to", action: "Actions" };
