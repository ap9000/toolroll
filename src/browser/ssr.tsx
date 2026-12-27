/**
 * The workspace drawn on the server (scripts/browser-build.mjs bundles this for Node as dist/ssr-workspace.js): the
 * same React tree the browser renders (app.tsx WorkspaceApp), as markup the document carries, so a first visit paints
 * the page before any script has arrived; the browser then hydrates it (app.tsx). Rendered per request from that
 * request's own workspace and env and nothing else: no module state carries one render into the next (ssr.test.ts).
 */
import { renderToStaticMarkup, renderToString } from "react-dom/server";
import type { BrowserFocusTask, BrowserStepUp, BrowserWorkspace } from "../browser-workspace.js";
import { WorkspaceApp } from "./app.js";
import { provideParts } from "./lazy-views.js";
import { withRenderEnv, type RenderEnv } from "./render-env.js";
import { FastOwnerActsContext, FormToken, LocalStepUpContext, Passwordless, StepUpContext } from "./ui/post-form.js";
import { FocusTaskCard } from "./ui/task-parts.js";
import { ViewHost } from "./views/index.js";
import * as views from "./views/bundle.js";
import * as moreViews from "./views/more-views.js";
import * as task from "./views/task-view.js";
import * as general from "./views/general-view.js";
import * as appearance from "./views/appearance-view.js";
import * as whatsNew from "./views/whats-new-view.js";
import * as settings from "./views/settings-view.js";
import * as flows from "./views/flows-extra-view.js";
import * as pages from "./views/pages-bundle.js";
import * as flow from "./views/flow-view.js";
import * as result from "./views/result-view.js";
import * as agentsLive from "./views/agents-live-view.js";
import * as teamChat from "./team-chat.js";
import * as chat from "./chat-parts.js";
import * as roadmap from "./views/roadmap-view.js";
import * as roadmapItem from "./views/roadmap-detail.js";
import * as decideDeck from "./views/decide-deck.js";
import * as forYou from "./needs-list.js";
import * as directChat from "./views/direct-chat-view.js";
import * as gallery from "./views/kit-gallery.js";
import * as library from "./views/library-view.js";
import * as libraryItem from "./views/library-item.js";
import * as search from "./views/search-view.js";
import * as archive from "./views/archive-view.js";

// The split parts are all in this one bundle: a view renders at once, never through a fallback.
provideParts({ search, views, "more-views": moreViews, task, "whats-new": whatsNew, settings, general, appearance, flows, pages, flow, result, "agents-live": agentsLive, "team-chat": teamChat, chat, roadmap, "roadmap-item": roadmapItem, "decide-deck": decideDeck, "for-you": forYou, "direct-chat": directChat, archive, "kit-gallery": gallery, library, "library-item": libraryItem });

/** The workspace's markup, as the browser's first render of the same workspace and env draws it. */
export function renderWorkspace(workspace: BrowserWorkspace, env: RenderEnv): string {
  const markup = withRenderEnv(env, () => renderToString(<WorkspaceApp initial={workspace} />));
  // A part that threw is left for the browser to draw (React marks its boundary `<!--$!-->`): that would be an empty
  // space swapped for content once the page hydrates, so the whole page goes without a server render instead.
  if (markup.includes("<!--$!-->")) throw new Error("renderWorkspace: a part of the page failed to render on the server");
  return markup;
}

/** Render a standalone view to static HTML for non-workspace callers (e.g. Bearer HTML reads / SSR). */
export function renderViewMarkup(
  view: NonNullable<BrowserWorkspace["view"]>,
  csrf: string,
  env: RenderEnv,
  options?: { passwordless?: boolean; fastActs?: readonly string[]; stepUp?: BrowserStepUp; localStepUp?: string },
): string {
  return withRenderEnv(env, () => renderToStaticMarkup(
    <FormToken.Provider value={csrf}>
      <Passwordless.Provider value={options?.passwordless === true}>
        <FastOwnerActsContext.Provider value={new Set(options?.fastActs ?? [])}>
          <StepUpContext.Provider value={options?.stepUp}>
            <LocalStepUpContext.Provider value={options?.localStepUp}>
              <ViewHost view={view} csrf={csrf} />
            </LocalStepUpContext.Provider>
          </StepUpContext.Provider>
        </FastOwnerActsContext.Provider>
      </Passwordless.Provider>
    </FormToken.Provider>,
  ));
}

/** Render a standalone focused-task live region (`#task-chat-live`) via React SSR. */
export function renderFocusTaskMarkup(
  focus: BrowserFocusTask,
  csrf: string,
  env: RenderEnv,
  options?: { passwordless?: boolean; fastActs?: readonly string[]; stepUp?: BrowserStepUp; localStepUp?: string },
): string {
  return withRenderEnv(env, () => renderToStaticMarkup(
    <FormToken.Provider value={csrf}>
      <Passwordless.Provider value={options?.passwordless === true}>
        <FastOwnerActsContext.Provider value={new Set(options?.fastActs ?? [])}>
          <StepUpContext.Provider value={options?.stepUp}>
            <LocalStepUpContext.Provider value={options?.localStepUp}>
              <FocusTaskCard focus={focus} />
            </LocalStepUpContext.Provider>
          </StepUpContext.Provider>
        </FastOwnerActsContext.Provider>
      </Passwordless.Provider>
    </FormToken.Provider>,
  ));
}

// The server's own static pages (src/server/one-time-secret.ts) draw with this bundle's React: the package has none.
export { createElement } from "react";
export { renderToStaticMarkup };
