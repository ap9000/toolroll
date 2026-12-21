/**
 * The workspace's views (views/bundle.ts), the task page, Settings, the flow pages, the other pages (views/pages-bundle.ts), the Flows
 * canvas, a result, the Live grid and team chat load on their own
 * (scripts/browser-build.mjs splits them into hashed chunks): the shell carries only what every page needs, and a page
 * fetches its own view's chunks beside the bundle (browser-shell.ts preloads them, from browser-lazy-parts.ts). The app waits for them before it first renders a
 * page (app.tsx) or shows one in place (navigate.ts), so a view is drawn at once, never through a fallback.
 *
 * The chunks load as module imports of the page's own module script, under the page's unchanged policy: a nonce'd
 * module's imports carry its nonce (HTML: descendant script fetch options), so `script-src 'nonce-…'` admits them.
 */
import { use, useEffect, useId, useLayoutEffect, useRef, useState, type ComponentType, type ReactNode } from "react";
import { deferredPartsOf, lazyPartsOf, type LazyPart } from "../browser-lazy-parts.js";
import { ViewProblem } from "./view-boundary.js";
import { TOAST_EVENT, type ToastAsk } from "./toast.js";
import { ON_SERVER, whenHydrated } from "./render-env.js";

const loaders = {
  search: () => import("./views/search-view.js"),
  views: () => import("./views/bundle.js"),
  "more-views": () => import("./views/more-views.js"),
  task: () => import("./views/task-view.js"),
  settings: () => import("./views/settings-view.js"),
  general: () => import("./views/general-view.js"),
  appearance: () => import("./views/appearance-view.js"),
  flows: () => import("./views/flows-extra-view.js"),
  pages: () => import("./views/pages-bundle.js"),
  flow: () => import("./views/flow-view.js"),
  result: () => import("./views/result-view.js"),
  "agents-live": () => import("./views/agents-live-view.js"),
  "team-chat": () => import("./team-chat.js"),
  chat: () => import("./chat-parts.js"),
  roadmap: () => import("./views/roadmap-view.js"),
  "roadmap-item": () => import("./views/roadmap-detail.js"),
  "decide-deck": () => import("./views/decide-deck.js"),
  "kit-gallery": () => import("./views/kit-gallery.js"),
  library: () => import("./views/library-view.js"),
  "library-item": () => import("./views/library-item.js"),
  archive: () => import("./views/archive-view.js"),
  "direct-chat": () => import("./views/direct-chat-view.js"),
} as const satisfies Record<LazyPart, () => Promise<unknown>>;
export type Modules = { [P in LazyPart]: Awaited<ReturnType<(typeof loaders)[P]>> };

/** The parts loaded so far, read synchronously so a loaded view renders in the same pass. */
const loaded: Partial<Modules> = {};
const loading = new Map<LazyPart, Promise<unknown>>();
const failed = new Set<LazyPart>();
/** One part's chunk, fetched once (together with any page-only stylesheet it exports). A failed fetch resolves to null (the view says so until the next page asks again). */
function load<P extends LazyPart>(part: P): Promise<Modules[P] | null> {
  let held = loading.get(part) as Promise<Modules[P] | null> | undefined;
  if (held === undefined) {
    held = (loaders[part]() as Promise<Modules[P]>).then(async module => {
      if ("ensureStyles" in module) await module.ensureStyles();
      loaded[part] = module;
      return module;
    }).catch(() => { failed.add(part); return null; });
    loading.set(part, held);
  }
  return held;
}

/** Every part given at once, for the server's render (ssr.tsx), which bundles them all and never suspends. */
export function provideParts(modules: Modules): void { Object.assign(loaded, modules); }

/** Parts the first hydration goes without (deferredPartsOf): asked for in a task of their own once the page has
 * hydrated, so the request starts when the page is already interactive. */
const deferred = new Set<LazyPart>();
const deferredLoads = new Map<LazyPart, Promise<unknown>>();
function loadAfterHydration(part: LazyPart): Promise<unknown> {
  let held = deferredLoads.get(part);
  if (held === undefined) {
    held = new Promise<void>(resolve => whenHydrated(() => setTimeout(resolve, 0))).then(() => load(part));
    deferredLoads.set(part, held);
  }
  return held;
}

/** Resolves once every part `page` shows has loaded or failed to (a failed one says so where it would be). A part that
 * failed before is fetched again. `takingOver`: the first hydration of a page the server drew, which goes without the
 * page's deferred parts. */
export function lazyPartsReady(page: Parameters<typeof lazyPartsOf>[0], takingOver = false): Promise<void> {
  const later = takingOver ? deferredPartsOf(page).filter(part => loaded[part] === undefined) : [];
  for (const part of later) deferred.add(part);
  return Promise.all(lazyPartsOf(page).filter(part => !later.includes(part)).map(part => {
    if (failed.delete(part)) loading.delete(part);
    return load(part);
  })).then(() => undefined);
}

/** The part's module, suspending (Suspense) until it has loaded; null when its chunk could not be fetched. */
function usePart<P extends LazyPart>(part: P): Modules[P] | null {
  return loaded[part] ?? use(load(part));
}

type Typed = { values: { at: number; value: string }[]; focused: number | null };
const FIELDS = "textarea, input:not([type=hidden]):not([type=checkbox]):not([type=radio]):not([type=submit]):not([type=button])";
/** What a person typed into the copy's fields (by their order in it), and which one held the focus. */
function typedInto(box: HTMLElement | null): Typed | null {
  if (box === null) return null;
  const fields = [...box.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>(FIELDS)];
  const values = fields.flatMap((field, at) => field.value !== field.defaultValue ? [{ at, value: field.value }] : []);
  const focused = fields.findIndex(field => field === document.activeElement);
  return values.length === 0 && focused < 0 ? null : { values, focused: focused < 0 ? null : focused };
}
/** Put it into the real part's same fields as if typed there, so its own state (a draft) has it. */
function carryTyped(box: HTMLElement, typed: Typed): void {
  const fields = [...box.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>(FIELDS)];
  for (const { at, value } of typed.values) {
    const field = fields[at];
    if (field === undefined || field.value !== field.defaultValue) continue;
    // Through the element's own value setter, which React's change tracking reads, not the instance's.
    Reflect.set(Object.getPrototypeOf(field) as object, "value", value, field);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  }
  if (typed.focused !== null) fields[typed.focused]?.focus();
}

/**
 * Where a deferred part is drawn (deferredPartsOf, the Lead chat's code beside a task or a result). On a page the server
 * drew, the first hydration adopts the server's markup for it as it stands (a copy, inert), so the page hydrates and
 * answers without that code; once the page has hydrated the code is asked for, and the real part replaces the copy.
 * A re-render meanwhile keeps the same copy. Anywhere else the part has loaded before the first render and is drawn at
 * once. The wrapper is `display: contents`, so the part lays out as a child of the wrapper's parent.
 */
export function DeferredPart({ part = "chat", children }: { part?: LazyPart; children: ReactNode }) {
  const id = useId();
  const [ready, setReady] = useState(() => ON_SERVER || loaded[part] !== undefined || !deferred.has(part));
  // Read once, at the first render: the server's markup for this part, which the hydration adopts unchanged.
  const [copy] = useState(() => ready ? "" : document.querySelector(`[data-deferred-part="${CSS.escape(id)}"]`)?.innerHTML ?? "");
  // The copy takes no input (inert): text typed into it, or a Send that posts it as a plain form, would be lost when the
  // real part replaces it, a moment after the page answers.
  const box = useRef<HTMLDivElement>(null);
  // Typed before the page's code had even arrived (inert comes with it): carried into the real part's same fields.
  const typed = useRef<Typed | null>(null);
  useLayoutEffect(() => {
    if (box.current === null) return;
    box.current.inert = !ready;
    if (ready && typed.current !== null) { carryTyped(box.current, typed.current); typed.current = null; }
  }, [ready]);
  useEffect(() => {
    if (ready) return;
    let live = true;
    void loadAfterHydration(part).then(() => {
      if (!live) return;
      typed.current = typedInto(box.current);
      setReady(true);
    });
    return () => { live = false; };
  }, [part, ready]);
  useEffect(() => {
    // What binds the server's markup from outside React (kit behavior, lazy diffs) binds the real part too.
    if (ready && copy !== "") window.dispatchEvent(new CustomEvent("standing-orders:workspace-rendered"));
  }, [ready, copy]);
  return ready
    ? <div ref={box} data-deferred-part={id} className="contents">{children}</div>
    : <div ref={box} data-deferred-part={id} className="contents" dangerouslySetInnerHTML={{ __html: copy }} suppressHydrationWarning />;
}

/** A component of a part, drawn once the part has loaded. */
function lazily<P extends LazyPart, K extends keyof Modules[P]>(part: P, name: K) {
  type C = Modules[P][K] extends ComponentType<infer Props> ? Props & object : never;
  return function Lazily(props: C) {
    const View = usePart(part)?.[name] as ComponentType<object> | undefined;
    return View === undefined ? <ViewProblem loading /> : <View {...(props as object)} />;
  };
}

export const WorkView = lazily("views", "WorkView");
export const DecideDeckView = lazily("decide-deck", "DecideDeckView");
export const RoadmapView = lazily("roadmap", "RoadmapView");
export const RoadmapItemView = lazily("roadmap-item", "RoadmapItemView");
export const LibraryView = lazily("library", "LibraryView");
export const LibraryItem = lazily("library-item", "LibraryItem");
export const ArchiveView = lazily("archive", "ArchiveView");
export const TasksView = lazily("views", "TasksView");
export const TaskView = lazily("task", "TaskView");
export const TaskDetails = lazily("task", "TaskDetails");
export const ResultView = lazily("result", "ResultView");
export const SelectedResult = lazily("result", "SelectedResult");
export const WorkspaceResult = lazily("result", "WorkspaceResult");
export const ProjectsView = lazily("more-views", "ProjectsView");
export const FlowView = lazily("flow", "FlowView");
export const AgentsView = lazily("more-views", "AgentsView");
export const LiveGrid = lazily("agents-live", "LiveGrid");
export const SearchView = lazily("search", "SearchView");
export const GeneralView = lazily("general", "GeneralView");
export const AppearanceView = lazily("appearance", "AppearanceView");
export const SettingsView = lazily("settings", "SettingsView");
export const FlowsListView = lazily("flows", "FlowsListView");
export const FlowImportView = lazily("flows", "FlowImportView");
export const NewFlowView = lazily("flows", "NewFlowView");
export const GalleryUseView = lazily("flows", "GalleryUseView");
export const KitGallery = lazily("kit-gallery", "KitGallery");
export const KitView = lazily("flows", "KitView");
export const SubagentsListView = lazily("flows", "SubagentsListView");
export const SubagentDetailView = lazily("flows", "SubagentDetailView");
export const RecipeRunView = lazily("flows", "RecipeRunView");
export const RecipeEditorView = lazily("flows", "RecipeEditorView");
export const RecipePreviewView = lazily("flows", "RecipePreviewView");
export const LedgerView = lazily("pages", "LedgerView");
export const MenuView = lazily("pages", "MenuView");
export const NotFoundView = lazily("pages", "NotFoundView");
export const NoticePageView = lazily("pages", "NoticePageView");
export const RefusalView = lazily("pages", "RefusalView");
export const ProjectDetailView = lazily("pages", "ProjectDetailView");
export const ProjectBrowseView = lazily("pages", "ProjectBrowseView");
export const ProjectGithubView = lazily("pages", "ProjectGithubView");
export const ProjectPickView = lazily("pages", "ProjectPickView");
export const ProjectOutsideAddView = lazily("pages", "ProjectOutsideAddView");
export const CodeMapView = lazily("pages", "CodeMapView");
export const FlakyTestsView = lazily("pages", "FlakyTestsView");
export const ArchiveTasksView = lazily("pages", "ArchiveTasksView");
export const NewTaskView = lazily("pages", "NewTaskView");
export const FastStartView = lazily("pages", "FastStartView");
export const ImportTaskView = lazily("pages", "ImportTaskView");
export const RunView = lazily("pages", "RunView");
export const DecisionView = lazily("pages", "DecisionView");
export const EvidenceView = lazily("pages", "EvidenceView");
export const ReleaseSheetView = lazily("pages", "ReleaseSheetView");
export const TaskResumeView = lazily("pages", "TaskResumeView");
export const QueueOrderView = lazily("pages", "QueueOrderView");
export const TaskLandView = lazily("pages", "TaskLandView");
export const TaskHistoryProblemView = lazily("pages", "TaskHistoryProblemView");
export const DemoChatView = lazily("pages", "DemoChatView");
export const ChatFallbackView = lazily("pages", "ChatFallbackView");
export const ActionReviewView = lazily("pages", "ActionReviewView");
export const SweepView = lazily("pages", "SweepView");
export const WelcomeView = lazily("pages", "WelcomeView");
export const CodeThreadView = lazily("pages", "CodeThreadView");
export const CodeShippingView = lazily("pages", "CodeShippingView");
export const CodeNoticeView = lazily("pages", "CodeNoticeView");
export const DirectChatsListView = lazily("direct-chat", "DirectChatsListView");
export const DirectChatDetailView = lazily("direct-chat", "DirectChatDetailView");
export const DirectChatShipView = lazily("pages", "DirectChatShipView");
export const TeamChat = lazily("team-chat", "TeamChat");
export const LeadChat = lazily("chat", "LeadChat");
export const ActionCards = lazily("chat", "ActionCards");
export const LineSteer = lazily("chat", "LineSteer");
export const FirstRun = lazily("chat", "FirstRun");
export const FocusTaskCard = lazily("chat", "FocusTaskCard");

/** The toasts' host (sonner), loaded after the page is drawn: no page needs it to show, only to report an act. Toasts
 * are asked for by event (toast.ts); one asked before it loaded shows once it has. */
export function Toaster() {
  const [Host, setHost] = useState<ComponentType | null>(null);
  useEffect(() => {
    let live = true;
    // Asked for in a task of its own once the page has hydrated in full (whenHydrated: the root and every Suspense
    // boundary the server drew), so it never lands on a first visit's critical path. Its own root commit is too early:
    // a page's view hydrates in its boundary a few tasks later, and on a heavy page (Settings: models) the toasts'
    // chunk started first, one request more before the page's rendered event.
    const host = new Promise(resolve => whenHydrated(() => setTimeout(resolve, 0))).then(() => import("./ui/sonner.js"));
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
