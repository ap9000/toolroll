/** Rebuilt pages: the view's kind picks the component. */
import { appearanceOf } from "../../browser-lazy-parts.js";
import type { BrowserView, BrowserWorkspace } from "../../browser-workspace.js";
import { Suspense } from "react";
import type { ResultSlot, ThreadChat } from "./task-view.js";
// Every view loads as its own chunk (lazy-views.tsx); their styles stay in the one stylesheet.
import {
  ActionReviewView,
  AgentsView,
  AppearanceView,
  GeneralView,
  ArchiveTasksView,
  LibraryView,
  LibraryItem,
  ArchiveView,
  WhatsNewView,
  ChatFallbackView,
  CodeMapView,
  CodeNoticeView,
  CodeShippingView,
  CodeThreadView,
  DecideDeckView,
  DecisionView,
  DemoChatView,
  DirectChatDetailView,
  DirectChatShipView,
  DirectChatsListView,
  EvidenceView,
  FastStartView,
  FlakyTestsView,
  ForYou,
  FlowImportView,
  FlowsListView,
  FlowView,
  GalleryUseView,
  ImportTaskView,
  KitGallery,
  KitView,
  LedgerView,
  LiveGrid,
  MenuView,
  NewFlowView,
  NewTaskView,
  NotFoundView,
  NoticePageView,
  RefusalView,
  ProjectBrowseView,
  ProjectDetailView,
  ProjectGithubView,
  ProjectOutsideAddView,
  ProjectPickView,
  ProjectsView,
  QueueOrderView,
  RecipeEditorView,
  RecipePreviewView,
  RecipeRunView,
  ReleaseSheetView,
  ResultView,
  RoadmapItemView,
  RoadmapView,
  RunView,
  SearchView,
  SelectedResult,
  SettingsView,
  SubagentDetailView,
  SubagentsListView,
  SweepView,
  TaskHistoryProblemView,
  TaskLandView,
  TaskResumeView,
  TaskView,
  WelcomeView,
  WorkView,
} from "../lazy-views.js";
// The console's base and the pages' own rules, restored after M3 (each sheet says which views draw it), first: they came
// before every view's own sheet then.
import "../ui/base.css";
import "../ui/parts.css";
import "./task.css";
import "./pages.css";
import "./flows.css";
import "./coding.css";
import "./settings.css";
import "./agents.css";
import "./home.css";
import "./work.css";
// roadmap.css and flow-view.css build as lazy CSS chunks of their own (scripts/browser-build.mjs LAZY_STYLES), loaded only
// on the Roadmap pages and a workflow's own page.

/** The task page's Result tab: the result view's own component, one per result run (its answers and drafts are that run's). */
const taskResult: ResultSlot = (selected, csrf, current, beforeDecision) => <SelectedResult key={`${selected.taskId}:${selected.build ?? ""}`} selected={selected} csrf={csrf} inTask={{ current }} beforeDecision={beforeDecision} />;
import "../history.css";
import { HydrationMark } from "../render-env.js";

export { TaskDetails } from "../lazy-views.js";
export type { ThreadChat } from "./task-view.js";

export type BoardScope = { name: string; project: string | null };

function renderView(
  view: BrowserView,
  csrf: string,
  taskChat: ThreadChat | null,
  taskDetails: boolean,
  workspace: BrowserWorkspace | null,
  onBoard?: (scope: BoardScope | null) => void,
) {
  const appearance = appearanceOf(view);
  if (appearance) return <AppearanceView {...appearance} />;
  if (view.kind === "settings-area" && view.group === "general") return <GeneralView view={view} />;
  switch (view.kind) {
    // Work's own list and board, never a page of its own.
    case "tasks":
      return null;
    case "task":
      return <TaskView view={view} chat={taskChat} details={taskDetails} csrf={csrf} result={taskResult} />;
    case "library":
      return <LibraryView view={view} />;
    case "library-item":
      return <LibraryItem view={view} />;
    case "archive":
      return <ArchiveView view={view} />;
    case "projects":
      return <ProjectsView view={view} csrf={csrf} />;
    case "result":
      return <ResultView view={view} csrf={csrf} />;
    case "flow":
      return <FlowView view={view} csrf={csrf} />;
    case "agents":
      return <AgentsView view={view} LiveGrid={LiveGrid} leadsHref={workspace?.sharedThreadsHref} />;
    case "work":
      return <WorkView view={view} workspace={workspace} DecideDeck={DecideDeckView} ForYou={ForYou} />;
    case "roadmap":
      return <RoadmapView view={view} csrf={csrf} onBoard={onBoard} />;
    case "roadmap-item":
      return <RoadmapItemView view={view} csrf={csrf} />;
    case "search":
      return <SearchView view={view} workspace={workspace} />;
    case "home":
      return null;

    case "whats-new":
      return <WhatsNewView view={view.view} />;

    // SettingsBrowserView
    case "people":
    case "settings-passkeys":
    case "settings-sessions":
    case "caps":
    case "settings-home":
    case "settings-area":
    case "settings-spend":
    case "settings-mode":
    case "settings-mode-confirm":
    case "settings-control":
    case "settings-models":
    case "settings-tools":
    case "settings-project":
    case "settings-project-picker":
    case "settings-approval":
    case "settings-updates":
    case "settings-knowledge":
    case "settings-learning":
    case "settings-lead":
    case "settings-chat-app":
    case "settings-chat-approval":
    case "settings-skills":
    case "settings-phone":
      return <SettingsView view={view} />;

    // ExtraBrowserView (44)
    case "flows-list":
      return <FlowsListView view={view} />;
    case "flow-import":
      return <FlowImportView view={view} />;
    case "new-flow":
      return <NewFlowView view={view} />;
    case "gallery-use":
      return <GalleryUseView view={view} workspace={workspace} />;
    case "kit-gallery":
      return <KitGallery theme={view.theme} />;
    case "kit":
      return <KitView view={view} />;
    case "subagents":
      return <SubagentsListView view={view} />;
    case "subagent":
      return <SubagentDetailView view={view} />;
    case "recipe-run":
      return <RecipeRunView view={view} />;
    case "recipe-editor":
      return <RecipeEditorView view={view} />;
    case "recipe-preview":
      return <RecipePreviewView view={view} />;
    case "ledger":
      return <LedgerView view={view} />;
    case "menu":
      return <MenuView view={view} />;
    case "not-found":
      return <NotFoundView view={view} />;
    case "notice-page":
      return <NoticePageView view={view} />;
    case "refusal":
      return <RefusalView view={view} />;
    case "project-detail":
      return <ProjectDetailView view={view} />;
    case "project-browse":
      return <ProjectBrowseView view={view} />;
    case "project-github":
      return <ProjectGithubView view={view} />;
    case "project-pick":
      return <ProjectPickView view={view} />;
    case "project-outside-add":
      return <ProjectOutsideAddView view={view} />;
    case "code-map":
      return <CodeMapView view={view} />;
    case "flaky-tests":
      return <FlakyTestsView view={view} />;
    case "archive-tasks":
      return <ArchiveTasksView view={view} />;
    case "new-task":
      return <NewTaskView view={view} />;
    case "fast-start":
      return <FastStartView view={view} />;
    case "import-task":
      return <ImportTaskView view={view} />;
    case "run":
      return <RunView view={view} csrf={csrf} result={taskResult} />;
    case "decision":
      return <DecisionView view={view} />;
    case "evidence":
      return <EvidenceView view={view} />;
    case "release-sheet":
      return <ReleaseSheetView view={view} />;
    case "task-resume":
      return <TaskResumeView view={view} />;
    case "queue-order":
      return <QueueOrderView view={view} />;
    case "task-land":
      return <TaskLandView view={view} />;
    case "task-history-problem":
      return <TaskHistoryProblemView view={view} csrf={csrf} result={taskResult} />;
    case "demo-chat":
      return <DemoChatView view={view} />;
    case "chat-fallback":
      return <ChatFallbackView view={view} />;
    case "action-review":
      return <ActionReviewView view={view} />;
    case "sweep":
      return <SweepView view={view} />;
    case "welcome":
      return <WelcomeView view={view} />;
    case "code-thread":
      return <CodeThreadView view={view} />;
    case "code-shipping":
      return <CodeShippingView view={view} />;
    case "code-notice":
      return <CodeNoticeView view={view} />;
    case "direct-chats-list":
      return <DirectChatsListView view={view} />;
    case "direct-chat-detail":
      return <DirectChatDetailView view={view} />;
    case "direct-chat-ship":
      return <DirectChatShipView view={view} />;
  }
}

/** The views that were React before M3. Every other view is a page the server used to draw, inside a
 * `.so-native-region`: it keeps that class, so the scoped preflight (tailwind.css) leaves it alone and the native
 * region's rules (workspace.css) still style it. */
const REACT_VIEWS: ReadonlySet<BrowserView["kind"]> = new Set(["tasks", "task", "projects", "result", "flow", "agents", "work", "search", "home", "archive", "roadmap", "roadmap-item"]);

/** `taskChat`: the task's conversation as thread entries and its composer; `taskDetails`: false when the shell shows Details beside the page. */
export function ViewHost({ view, csrf, taskChat = null, taskDetails = true, workspace = null, onBoard }: { view: BrowserView; csrf: string; taskChat?: ThreadChat | null; taskDetails?: boolean; workspace?: BrowserWorkspace | null; onBoard?: (scope: BoardScope | null) => void }) {
  return <div data-view={view.kind} className={REACT_VIEWS.has(view.kind) ? "w-full" : "w-full so-native-region"}><Suspense fallback={null}><HydrationMark />
    {renderView(view, csrf, taskChat, taskDetails, workspace, onBoard)}
  </Suspense></div>;
}
