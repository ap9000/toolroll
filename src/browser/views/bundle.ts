/** The workspace's own views, one chunk (lazy-views.tsx "views"): a page with one fetches it beside the bundle.
 * One chunk rather than one per view: on HTTP/1.1 every extra file a first visit fetches costs a round trip, and these
 * share most of their code. Settings, the flow pages, the other pages, the Flows canvas, a result and the Live grid are
 * chunks of their own (settings-view.tsx, flows-extra-view.tsx, pages-bundle.ts): a Work page never carries their code. */
export { WorkView } from "./work-view.js";
export { TasksView } from "./tasks-view.js";
export { TaskView, TaskDetails } from "./task-view.js";
export { ProjectsView } from "./projects-view.js";
export { AgentsView } from "./agents-view.js";
export { SearchView } from "./search-view.js";
