import type { IncomingMessage } from "node:http";
import { libraryQuery } from "../contracts/library.js";
import { LIBRARY_LABEL, type LibraryQuery, type LibraryView } from "../contracts/library-types.js";
import { admitted, libraryActor, personalLibrary } from "../library/access.js";
import { canvasAlias, libraryBlob, libraryDetail, libraryImage, libraryPage, pageAlias } from "../library/items.js";
import { libraryList } from "../library/search.js";
import { pageDraftScope } from "../pages.js";
import { pageRights } from "./canvas-pages.js";
import type { HandlerContext } from "./handler-context.js";
import { handlersOf } from "./handler-registry.js";
import { SAFETY, respond } from "./http.js";
import { rereadBrowser } from "./live.js";
import type { ServerRuntime } from "./runtime.js";
import { viewScreen } from "./screen.js";
import type { Who } from "./session.js";

export function libraryReader(runtime: ServerRuntime, who: Who, request: IncomingMessage) {
  if (who.via !== "cookie") return null;
  const actor = libraryActor(runtime.store, who.name, who.session.generation, runtime.visible,
    runtime.leadPrincipal(who)?.history, () => rereadBrowser(runtime, request, who) !== null);
  if (!actor) return null;
  const pages = pageRights(runtime.store.accountOf(who.name), who);
  if (pages.canEdit && !runtime.store.isDemo()) pages.draftScope = pageDraftScope(runtime.store, who.name);
  return { ...actor, pages };
}

/** Only an admitted General item resolves to null. Hidden and missing resolve to undefined. */
export function libraryProject(runtime: ServerRuntime, who: Who, request: IncomingMessage, id: string) {
  const actor = libraryReader(runtime, who, request);
  return actor ? admitted(actor, id).items[0]?.repo : undefined;
}

/** Project Settings links to the same stable item as Library, only for its current reader. */
export function projectCanvas(runtime: ServerRuntime, ctx: HandlerContext, repo: string): string | null {
  const actor = libraryReader(runtime, ctx.who, ctx.request);
  if (!actor) return null;
  const origin = runtime.store.handle.prepare("SELECT item_id FROM library_origin WHERE adapter='canvas' AND scope_key=? AND native_id='canvas'").get(repo);
  if (!origin) return null;
  const item = admitted(actor, String(origin["item_id"])).items[0];
  return item?.repo === repo && item.kind === "canvas" ? "/library?item=" + encodeURIComponent(item.id) : null;
}

function filters(params: URLSearchParams): LibraryQuery | null {
  const fields = Object.fromEntries([...params].filter(([, value]) => value !== ""));
  const parsed = libraryQuery.safeParse(fields);
  if (!parsed.success) return null;
  return Object.fromEntries(Object.entries(parsed.data).filter(([, value]) => value !== ""));
}

export function libraryHandlers(runtime: ServerRuntime, indexState: () => LibraryView["indexState"]) {
  async function read({ url, who, request, response, now, route }: HandlerContext) {
    const actor = libraryReader(runtime, who, request);
    const json = (status: number, answer: unknown) => respond(response, status, "application/json", JSON.stringify(answer));
    const missing = () => json(404, { error: "Item unavailable." });
    if (!actor) return missing();
    const params = url.searchParams;
    const option = params.get("option");
    const id = url.pathname.split("/")[4] ?? "";
    const redirect = (location: string) => {
      response.writeHead(302, { ...SAFETY, Location: location });
      response.end();
    };
    switch (route.id) {
      case "canvas.alias": return redirect("/library?kind=canvas");
      case "canvas.item": {
        const slug = url.pathname.split("/")[2]!;
        const item = canvasAlias(actor, slug);
        if (item) return redirect("/library?item=" + encodeURIComponent(item));
        const target = pageAlias(actor, slug, params.get("project"));
        if (!target) return missing();
        if (!target.has("q") && option && /^[A-Z]$/.test(option)) target.set("option", option);
        return redirect("/library?" + target);
      }
      case "engine.library.image": {
        const image = libraryImage(actor, id, { screen: params.get("screen") ?? "",
          variant: params.get("variant") ?? "", key: params.get("key") ?? "" });
        if (!image) return missing();
        response.writeHead(200, { ...SAFETY, "Content-Security-Policy": "sandbox; default-src 'none'",
          "Cache-Control": "private, no-store", "Content-Type": image.mime, ETag: '"' + image.digest + '"' });
        response.end(image.data);
        return;
      }
      case "engine.library.download": {
        const file = libraryBlob(actor, id);
        if (!file) return missing();
        response.writeHead(200, { ...SAFETY, "Cache-Control": "private, no-store", "Content-Type": "application/octet-stream",
          "Content-Disposition": "attachment; filename*=UTF-8''" + encodeURIComponent(file.row.filename).replace(/['()*]/g, c => "%" + c.charCodeAt(0).toString(16)) });
        response.end(file.data);
        return;
      }
      case "engine.library.item": {
        const view = libraryDetail(actor, id, runtime.evidenceRoot, now);
        return view ? json(200, view) : missing();
      }
    }
    const query = filters(params);
    if (!query) return json(400, { error: "Check the search and filters." });
    const item = params.get("item");
    const listing = () => {
      const result = libraryList(actor,query,now);
      const state = indexState();
      if (state) result.indexState = state;
      return result;
    };
    if (route.id !== "library.page") return json(200, listing());
    const slug = params.get("page");
    const view = item !== null ? libraryDetail(actor, item, runtime.evidenceRoot, now)
      : slug !== null ? libraryPage(actor, query.project ?? personalLibrary(actor)?.id ?? "", slug, now) : listing();
    if (!view) return runtime.sendScreen(response, 404, viewScreen(LIBRARY_LABEL, { kind: "not-found", path: "/library", title: "Item unavailable." },
      { chrome: runtime.chromeFor(null, "none") }));
    if (view.kind === "library-item") {
      if (view.detail.type === "page" && option && view.detail.options.some(o => o.key === option)) view.detail.option = option;
      const back = new URLSearchParams(Object.entries(query).map(([k,v]) => [k, String(v)])).toString();
      if (back) view.back += "?" + back;
    }
    runtime.sendScreen(response, 200, viewScreen(LIBRARY_LABEL, view, { chrome: runtime.chromeFor(null, "none") }));
  }
  return handlersOf("pages", {
    "library.page": ctx => read(ctx),
    "canvas.alias": ctx => read(ctx),
    "canvas.item": ctx => read(ctx),
    "engine.library.items": ctx => read(ctx),
    "engine.library.search": ctx => read(ctx),
    "engine.library.item": ctx => read(ctx),
    "engine.library.image": ctx => read(ctx),
    "engine.library.download": ctx => read(ctx),
  });
}
