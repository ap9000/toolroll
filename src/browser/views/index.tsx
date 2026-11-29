/** Rebuilt pages: the view's kind picks the component. */
import type { BrowserView, BrowserWorkspace } from "../../browser-workspace.js";
import { Suspense } from "react";
import type { ResultSlot, ThreadChat } from "./task-view.js";
// Every view loads as its own chunk (lazy-views.tsx); their styles stay in the one stylesheet.
import { AgentsView, FlowView, LiveGrid, ProjectsView, ResultView, SearchView, SelectedResult, TasksView, TaskView, WorkView } from "../lazy-views.js";
import "@xyflow/react/dist/style.css";
import "./flow-view.css";
import "./agents.css";
import "./home.css";
import "./work.css";

/** The task page's Result tab: the result view's own component, one per result run (its answers and drafts are that run's). */
const taskResult: ResultSlot = (selected, csrf, current) => <SelectedResult key={`${selected.taskId}:${selected.build ?? ""}`} selected={selected} csrf={csrf} inTask={{ current }} />;
import "../history.css";
import { HydrationMark } from "../render-env.js";

export { TaskDetails } from "../lazy-views.js";
export type { ThreadChat } from "./task-view.js";

/** `taskChat`: the task's conversation as thread entries and its composer; `taskDetails`: false when the shell shows Details beside the page. */
export function ViewHost({ view, csrf, taskChat = null, taskDetails = true, workspace = null }: { view: BrowserView; csrf: string; taskChat?: ThreadChat | null; taskDetails?: boolean; workspace?: BrowserWorkspace | null }) {
  return <div data-view={view.kind} className="w-full"><Suspense fallback={null}><HydrationMark />
    {view.kind === "tasks" ? <TasksView view={view} /> : view.kind === "task" ? <TaskView view={view} chat={taskChat} details={taskDetails} csrf={csrf} result={taskResult} /> : view.kind === "projects" ? <ProjectsView view={view} csrf={csrf} /> : view.kind === "result" ? <ResultView view={view} csrf={csrf} /> : view.kind === "flow" ? <FlowView view={view} csrf={csrf} /> : view.kind === "agents" ? <AgentsView view={view} LiveGrid={LiveGrid} /> : view.kind === "work" ? <WorkView view={view} /> : view.kind === "search" ? <SearchView view={view} workspace={workspace} /> : null}
  </Suspense></div>;
}
