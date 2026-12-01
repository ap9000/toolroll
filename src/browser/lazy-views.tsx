/**
 * The rebuilt views (one chunk, views/bundle.ts), the Flows canvas, a result, the Live grid and team chat load on their own
 * (scripts/browser-build.mjs splits them into hashed chunks): the shell carries only what every page needs, and a page
 * fetches its own view's chunks beside the bundle (browser-shell.ts preloads them, from browser-lazy-parts.ts). The app waits for them before it first renders a
 * page (app.tsx) or shows one in place (navigate.ts), so a view is drawn at once, never through a fallback.
 *
 * The chunks load as module imports of the page's own module script, under the page's unchanged policy: a nonce'd
 * module's imports carry its nonce (HTML: descendant script fetch options), so `script-src 'nonce-…'` admits them.
 */
import { use, useEffect, useState, type ComponentType } from "react";
import type { BrowserWorkspace } from "../browser-workspace.js";
import { lazyPartsOf, type LazyPart } from "../browser-lazy-parts.js";
import { KNotice } from "./ui/kit/index.js";
import { TOAST_EVENT, type ToastAsk } from "./toast.js";

const loaders = {
  views: () => import("./views/bundle.js"),
  flow: () => import("./views/flow-view.js"),
  result: () => import("./views/result-view.js"),
  "agents-live": () => import("./views/agents-live-view.js"),
  "team-chat": () => import("./team-chat.js"),
} as const satisfies Record<LazyPart, () => Promise<unknown>>;
export type Modules = { [P in LazyPart]: Awaited<ReturnType<(typeof loaders)[P]>> };

/** The parts loaded so far, read synchronously so a loaded view renders in the same pass. */
const loaded: Partial<Modules> = {};
const loading = new Map<LazyPart, Promise<unknown>>();
const failed = new Set<LazyPart>();
/** One part's chunk, fetched once. A failed fetch resolves to null (the view says so until the next page asks again). */
function load<P extends LazyPart>(part: P): Promise<Modules[P] | null> {
  let held = loading.get(part) as Promise<Modules[P] | null> | undefined;
  if (held === undefined) {
    held = (loaders[part]() as Promise<Modules[P]>).then(module => { loaded[part] = module; return module; }, () => { failed.add(part); return null; });
    loading.set(part, held);
  }
  return held;
}

/** Every part given at once, for the server's render (ssr.tsx), which bundles them all and never suspends. */
export function provideParts(modules: Modules): void { Object.assign(loaded, modules); }

/** Resolves once every part `page` shows has loaded or failed to (a failed one says so where it would be). A part that
 * failed before is fetched again. */
export function lazyPartsReady(page: Pick<BrowserWorkspace, "view" | "team"> & { result?: unknown }): Promise<void> {
  return Promise.all(lazyPartsOf(page).map(part => {
    if (failed.delete(part)) loading.delete(part);
    return load(part);
  })).then(() => undefined);
}

/** The part's module, suspending (Suspense) until it has loaded; null when its chunk could not be fetched. */
function usePart<P extends LazyPart>(part: P): Modules[P] | null {
  return loaded[part] ?? use(load(part));
}
const Unavailable = () => <KNotice>This part of the page didn't load. Reload to try again.</KNotice>;

/** A component of a part, drawn once the part has loaded. */
function lazily<P extends LazyPart, K extends keyof Modules[P]>(part: P, name: K) {
  type C = Modules[P][K] extends ComponentType<infer Props> ? Props & object : never;
  return function Lazily(props: C) {
    const View = usePart(part)?.[name] as ComponentType<object> | undefined;
    return View === undefined ? <Unavailable /> : <View {...(props as object)} />;
  };
}

export const WorkView = lazily("views", "WorkView");
export const TasksView = lazily("views", "TasksView");
export const TaskView = lazily("views", "TaskView");
export const TaskDetails = lazily("views", "TaskDetails");
export const ResultView = lazily("result", "ResultView");
export const SelectedResult = lazily("result", "SelectedResult");
export const WorkspaceResult = lazily("result", "WorkspaceResult");
export const ProjectsView = lazily("views", "ProjectsView");
export const FlowView = lazily("flow", "FlowView");
export const AgentsView = lazily("views", "AgentsView");
export const LiveGrid = lazily("agents-live", "LiveGrid");
export const SearchView = lazily("views", "SearchView");
export const SettingsView = lazily("views", "SettingsView");
export const CapsView = lazily("views", "CapsView");
export const PeopleView = lazily("views", "PeopleView");
export const SessionsView = lazily("views", "SessionsView");
export const FlowsListView = lazily("views", "FlowsListView");
export const FlowImportView = lazily("views", "FlowImportView");
export const NewFlowView = lazily("views", "NewFlowView");
export const GalleryUseView = lazily("views", "GalleryUseView");
export const KitView = lazily("views", "KitView");
export const SubagentsListView = lazily("views", "SubagentsListView");
export const SubagentDetailView = lazily("views", "SubagentDetailView");
export const RecipeRunView = lazily("views", "RecipeRunView");
export const RecipeEditorView = lazily("views", "RecipeEditorView");
export const RecipePreviewView = lazily("views", "RecipePreviewView");
export const LedgerView = lazily("views", "LedgerView");
export const MenuView = lazily("views", "MenuView");
export const NotFoundView = lazily("views", "NotFoundView");
export const NoticePageView = lazily("views", "NoticePageView");
export const ProjectDetailView = lazily("views", "ProjectDetailView");
export const ProjectBrowseView = lazily("views", "ProjectBrowseView");
export const ProjectGithubView = lazily("views", "ProjectGithubView");
export const ProjectPickView = lazily("views", "ProjectPickView");
export const ProjectOutsideAddView = lazily("views", "ProjectOutsideAddView");
export const CodeMapView = lazily("views", "CodeMapView");
export const FlakyTestsView = lazily("views", "FlakyTestsView");
export const ArchiveTasksView = lazily("views", "ArchiveTasksView");
export const NewTaskView = lazily("views", "NewTaskView");
export const FastStartView = lazily("views", "FastStartView");
export const ImportTaskView = lazily("views", "ImportTaskView");
export const RunView = lazily("views", "RunView");
export const DecisionView = lazily("views", "DecisionView");
export const EvidenceView = lazily("views", "EvidenceView");
export const ReleaseSheetView = lazily("views", "ReleaseSheetView");
export const TaskResumeView = lazily("views", "TaskResumeView");
export const QueueOrderView = lazily("views", "QueueOrderView");
export const TaskLandView = lazily("views", "TaskLandView");
export const TaskHistoryProblemView = lazily("views", "TaskHistoryProblemView");
export const DemoChatView = lazily("views", "DemoChatView");
export const ChatFallbackView = lazily("views", "ChatFallbackView");
export const ActionReviewView = lazily("views", "ActionReviewView");
export const SweepView = lazily("views", "SweepView");
export const WelcomeView = lazily("views", "WelcomeView");
export const CodeThreadView = lazily("views", "CodeThreadView");
export const CodeShippingView = lazily("views", "CodeShippingView");
export const CodeNoticeView = lazily("views", "CodeNoticeView");
export const DirectChatsListView = lazily("views", "DirectChatsListView");
export const DirectChatDetailView = lazily("views", "DirectChatDetailView");
export const DirectChatShipView = lazily("views", "DirectChatShipView");
export const TeamChat = lazily("team-chat", "TeamChat");

/** The toasts' host (sonner), loaded after the page is drawn: no page needs it to show, only to report an act. Toasts
 * are asked for by event (toast.ts); one asked before it loaded shows once it has. */
export function Toaster() {
  const [Host, setHost] = useState<ComponentType | null>(null);
  useEffect(() => {
    let live = true;
    const host = import("./ui/sonner.js");
    void host.then(module => { if (live) setHost(() => module.Toaster); }, () => undefined);
    const show = (event: Event) => {
      const asked = (event as CustomEvent<ToastAsk>).detail;
      void host.then(module => (asked.tone === "success" ? module.toast.success : module.toast.error)(asked.words), () => undefined);
    };
    window.addEventListener(TOAST_EVENT, show);
    return () => { live = false; window.removeEventListener(TOAST_EVENT, show); };
  }, []);
  return Host === null ? null : <Host />;
}
