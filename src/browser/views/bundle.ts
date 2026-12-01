/** The rebuilt views, one chunk (lazy-views.tsx "views"): a page with a view fetches it beside the bundle.
 * One chunk rather than one per view: on HTTP/1.1 every extra file a first visit fetches costs a round trip,
 * and the views share most of their code. The Flows canvas, a result and the Live grid stay apart. */
export { WorkView } from "./work-view.js";
export { TasksView } from "./tasks-view.js";
export { TaskView, TaskDetails } from "./task-view.js";
export { ProjectsView } from "./projects-view.js";
export { AgentsView } from "./agents-view.js";
export { SearchView } from "./search-view.js";
export { SettingsView, CapsView, PeopleView, SessionsView } from "./settings-view.js";
export {
  FlowsListView,
  FlowImportView,
  NewFlowView,
  GalleryUseView,
  KitView,
  SubagentsListView,
  SubagentDetailView,
  RecipeRunView,
  RecipeEditorView,
  RecipePreviewView,
} from "./flows-extra-view.js";
export {
  LedgerView,
  MenuView,
  NotFoundView,
  NoticePageView,
  ProjectDetailView,
  ProjectBrowseView,
  ProjectGithubView,
  ProjectPickView,
  ProjectOutsideAddView,
  CodeMapView,
  FlakyTestsView,
  ArchiveTasksView,
  NewTaskView,
  FastStartView,
  ImportTaskView,
  RunView,
  DecisionView,
  EvidenceView,
  ReleaseSheetView,
  TaskResumeView,
  QueueOrderView,
  TaskLandView,
  TaskHistoryProblemView,
  DemoChatView,
  ChatFallbackView,
  ActionReviewView,
  SweepView,
  WelcomeView,
} from "./pages-extra-view.js";
export {
  CodeThreadView,
  CodeShippingView,
  CodeNoticeView,
  DirectChatsListView,
  DirectChatDetailView,
  DirectChatShipView,
} from "./agent-threads-view.js";
