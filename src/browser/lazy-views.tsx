/**
 * The views most pages never show load on their own (scripts/browser-build.mjs splits them into hashed chunks): the
 * Flows canvas (with @xyflow and d3), a result and the Agents Live grid. A page that shows one names its chunks for the
 * browser to fetch beside the bundle (browser-shell.ts), and the app waits for them before it first
 * renders that page (app.tsx) or shows it in place (navigate.ts), so a view is drawn at once, never through a fallback.
 *
 * The chunks load as module imports of the page's own module script, under the page's unchanged policy: a nonce'd
 * module's imports carry its nonce (HTML: descendant script fetch options), so `script-src 'nonce-…'` admits them.
 */
import { use, type ComponentProps } from "react";
import type { BrowserWorkspace } from "../browser-workspace.js";
import { lazyPartsOf, type LazyPart } from "../browser-lazy-parts.js";
import { KNotice } from "./kit/index.js";

const loaders = {
  flow: () => import("./views/flow-view.js"),
  result: () => import("./views/result-view.js"),
  "agents-live": () => import("./views/agents-live-view.js"),
} as const satisfies Record<LazyPart, () => Promise<unknown>>;
type Modules = { [P in LazyPart]: Awaited<ReturnType<(typeof loaders)[P]>> };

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

/** Resolves once every part `page` shows has loaded or failed to (a failed one says so where it would be). A part that
 * failed before is fetched again. */
export function lazyPartsReady(page: Pick<BrowserWorkspace, "view">): Promise<void> {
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

export function FlowView(props: ComponentProps<Modules["flow"]["FlowView"]>) {
  const View = usePart("flow")?.FlowView;
  return View === undefined ? <Unavailable /> : <View {...props} />;
}
export function ResultView(props: ComponentProps<Modules["result"]["ResultView"]>) {
  const View = usePart("result")?.ResultView;
  return View === undefined ? <Unavailable /> : <View {...props} />;
}
export function SelectedResult(props: ComponentProps<Modules["result"]["SelectedResult"]>) {
  const View = usePart("result")?.SelectedResult;
  return View === undefined ? <Unavailable /> : <View {...props} />;
}
export function LiveGrid() {
  const View = usePart("agents-live")?.LiveGrid;
  return View === undefined ? <Unavailable /> : <View />;
}
