/** Work and its task board (TasksView), one chunk (lazy-views.tsx "views"): a Work page fetches it beside the bundle.
 * Projects, Agents and Search are a chunk of their own (more-views.ts), as are the task page, Settings, the flow pages,
 * the other pages, the Flows canvas, a result and the Live grid (task-view.tsx, settings-view.tsx, flows-extra-view.tsx,
 * pages-bundle.ts): a Work page never carries their code. */
export { WorkView } from "./work-view.js";
export { TasksView } from "./tasks-view.js";
