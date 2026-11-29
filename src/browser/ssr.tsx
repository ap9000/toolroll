/**
 * The workspace drawn on the server (scripts/browser-build.mjs bundles this for Node as dist/ssr-workspace.js): the
 * same React tree the browser renders (app.tsx WorkspaceApp), as markup the document carries, so a first visit paints
 * the page before any script has arrived; the browser then hydrates it (app.tsx). Rendered per request from that
 * request's own workspace and env and nothing else: no module state carries one render into the next (ssr.test.ts).
 */
import { renderToString } from "react-dom/server";
import type { BrowserWorkspace } from "../browser-workspace.js";
import { WorkspaceApp } from "./app.js";
import { provideParts } from "./lazy-views.js";
import { withRenderEnv, type RenderEnv } from "./render-env.js";
import * as views from "./views/bundle.js";
import * as flow from "./views/flow-view.js";
import * as result from "./views/result-view.js";
import * as agentsLive from "./views/agents-live-view.js";
import * as teamChat from "./team-chat.js";

// The split parts are all in this one bundle: a view renders at once, never through a fallback.
provideParts({ views, flow, result, "agents-live": agentsLive, "team-chat": teamChat });

/** The workspace's markup, as the browser's first render of the same workspace and env draws it. */
export function renderWorkspace(workspace: BrowserWorkspace, env: RenderEnv): string {
  const markup = withRenderEnv(env, () => renderToString(<WorkspaceApp initial={workspace} />));
  // A part that threw is left for the browser to draw (React marks its boundary `<!--$!-->`): that would be an empty
  // space swapped for content once the page hydrates, so the whole page goes without a server render instead.
  if (markup.includes("<!--$!-->")) throw new Error("renderWorkspace: a part of the page failed to render on the server");
  return markup;
}
