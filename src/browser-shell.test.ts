import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { createServer, request as httpRequest, type IncomingHttpHeaders, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { brotliCompressSync, brotliDecompressSync, gunzipSync, gzipSync } from "node:zlib";
import { browserAssetPath, browserAssetsAvailable, browserPreloadPaths, browserStylePaths, browserWorkspaceDocument, retainBrowserAssets, RETAINED_BUILDS, serveBrowserAsset, type RetainedBrowserAssets } from "./browser-shell.js";
import { gallery } from "./appearance.js";
import { lazyPartsOf } from "./browser-lazy-parts.js";
import type { BrowserView, BrowserWorkspace } from "./browser-workspace.js";
import { html, htmlString, reactMarkup } from "./html.js";

describe("the workspace document", () => {
  test("a `$` pattern in the page's data is kept as text, never expanded into the page", () => {
    const document = html`<html><head><title>Chat</title></head><body><main>Chat</main></body></html>`;
    const title = "Fix $` and $' and $& and $$";
    const workspace = { sensitive: false, firstRun: { steps: [], suggestions: [{ source: "issue", label: title, draft: title }], sandbox: null } } as unknown as BrowserWorkspace;
    const page = htmlString(browserWorkspaceDocument(document, workspace, "n0nce", ""));
    const data = /<script type="application\/json" id="standing-orders-workspace-data" nonce="n0nce">([^]*?)<\/script>/.exec(page)![1]!;
    expect(JSON.parse(data).firstRun.suggestions[0].label).toBe(title);
    expect(page.match(/<\/script>/g)).toHaveLength(4);
  });

  test("Settings and Customize each need only one view chunk beside core, with the picker only for a gallery", () => {
    const parts = (view: object) => lazyPartsOf({ view: view as BrowserView });
    const area = { kind: "settings-area", sections: [{ id: "appearance" }] };
    const withPicker = { ...area, sections: [{ id: "appearance", gallery: gallery() }] };
    expect(parts({ ...area, group: "general", sections: [{ id: "appearance", gallery: gallery(undefined, true) }] })).toEqual(["general"]);
    expect(parts(withPicker)).toEqual(["appearance"]);
    expect(parts({ kind: "welcome", gallery: gallery() })).toEqual(["appearance"]);
    expect(parts({ kind: "welcome" })).toEqual(["pages"]);
    expect(parts(area)).toEqual(["settings"]);
    for (const kind of ["settings-home", "settings-models", "settings-sessions", "settings-spend"]) {
      expect(parts({ kind })).toEqual(["settings"]);
    }
    // The document, two stylesheets and workspace.js leave two requests for core and the page.
    const core = browserPreloadPaths([]);
    expect(core).toHaveLength(1);
    const appearance = browserPreloadPaths(["appearance"]).filter(path => !core.includes(path));
    expect(appearance).toHaveLength(1);
    expect(browserPreloadPaths(["settings"])).toHaveLength(2);
    expect(browserPreloadPaths(["general"])).toHaveLength(2);
    for (const part of ["general", "settings", "pages"] as const) expect(browserPreloadPaths([part])).not.toContain(appearance[0]);
  });

  test("a page the server drew: its markup replaces the native body, its env rides with it, and its scripts wait for the stylesheets", () => {
    const document = html`<html><head><title>Work</title></head><body><main>old $& layout<noscript><p>Show</p></noscript></main></body></html>`;
    const env = { now: 1, zone: "Europe/London", locale: "en-GB", width: 390 };
    const page = htmlString(browserWorkspaceDocument(document, { sensitive: false, view: { kind: "work" } } as unknown as BrowserWorkspace, "n0nce", "",
      html``, { markup: reactMarkup('<div class="so-workspace">drawn</div>'), env }));
    expect(page).toContain(`<div id="standing-orders-workspace" data-live-reader="stream" data-render="${JSON.stringify(env).replace(/"/g, "&quot;")}"><div class="so-workspace">drawn</div></div>`);
    // The native page stays whole, inside one <noscript> (the stylesheet hides the drawn page where script doesn't run);
    // its own <noscript> parts become spans, so nothing of it escapes the outer one where script does.
    const native = /<noscript data-so-native>([\s\S]*)<\/noscript>/.exec(page)![1]!;
    expect(native).toBe('<main>old $& layout<span class="so-noscript"><p>Show</p></span></main>');
    expect(page.match(/<noscript\b/g)).toHaveLength(1);
    // The nonce is only ever the attribute of the shell's own scripts: never text inside the no-script page.
    expect(page.split("n0nce").length - 1).toBe(page.match(/<script\b[^>]*\bnonce="n0nce"/g)!.length);
    // Its scripts never take the line from what the first paint waits on: the head's script, ahead of the stylesheets,
    // asks for every one of them (modulepreload, its own nonce, never run) once the first stylesheet has loaded, and a
    // script right after the stylesheets (an inline script waits for them all) asks should none have said so. The
    // body's script runs the bundle. Every script is the shell's own.
    expect(page).not.toMatch(/<link rel="modulepreload"|<script type="module"/);
    const scripts = [...page.matchAll(/<script\b([^>]*)>/g)].map(one => one[1]!);
    expect(scripts).toHaveLength(4);
    for (const attrs of scripts) expect(attrs).toContain('nonce="n0nce"');
    const head = page.slice(0, page.indexOf("</head>"));
    for (const path of [browserAssetPath("workspace.js"), ...browserPreloadPaths(["views"])]) expect(head).toContain(JSON.stringify(path));
    expect(head).toContain("document.addEventListener('load',o,true)");
    expect(head.slice(head.lastIndexOf('rel="stylesheet"'))).toContain("window.__soFetchScripts()");
    expect(head).not.toContain("type='module'");
    expect(page.slice(page.indexOf("</head>"))).toContain(`s.src="${browserAssetPath("workspace.js")}"`);
    // With a charset, the head's script comes ahead of the stylesheets, so it hears the first one load.
    const charset = htmlString(browserWorkspaceDocument(html`<html><head><meta charset="utf-8"><title>Work</title></head><body><main>x</main></body></html>`,
      { sensitive: false, view: { kind: "work" } } as unknown as BrowserWorkspace, "n0nce", "", html``, { markup: reactMarkup('<div class="so-workspace">drawn</div>'), env }));
    expect(charset.indexOf("document.addEventListener('load',o,true)")).toBeLessThan(charset.indexOf('rel="stylesheet"'));
  });

  test("a drawn conversation is pinned to its latest message right after its markup, and a sensitive page keeps its one body script", () => {
    const document = html`<html><head><meta charset="utf-8"><title>Chat</title></head><body><main>Chat</main></body></html>`;
    const env = { now: 1, zone: "UTC", locale: "en-US", width: 390 };
    const drawn = { markup: reactMarkup('<div class="ui-conversation"><div><div id="chat-thread">hi</div></div></div>'), env };
    const chat = { sensitive: false, conversation: { sessionId: 1, messages: [] } } as unknown as BrowserWorkspace;
    const page = htmlString(browserWorkspaceDocument(document, chat, "n0nce", "", html``, drawn));
    const scripts = [...page.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/g)];
    // 5 scripts (2 head + the pin + data + 1 trailing body script), every one carrying the nonce.
    expect(scripts).toHaveLength(5);
    for (const [, attrs] of scripts) expect(attrs).toContain('nonce="n0nce"');
    // The head shows the drawn workspace (html.k-js) before the body is read...
    expect(scripts.slice(0, 2).some(([, , body]) => body!.includes("classList.add('k-js')"))).toBe(true);
    // ...and the pin runs the moment the drawn conversation ends, before the page's data and the module loader.
    const pin = scripts.find(([, , body]) => body!.includes("c.scrollTop=c.scrollHeight"))!;
    expect(page.slice(0, page.indexOf("</head>"))).toContain('<link rel="expect" href="#so-chat-pinned" blocking="render">');
    // The first paint waits for the element after the pin, never the script itself (WebKit paints before it has run).
    expect(page).toContain(`${pin[0]}<template id="so-chat-pinned"></template>`);
    expect(pin[2]).toContain(".ui-conversation>div");
    expect(page.indexOf('<div id="chat-thread">hi</div></div></div></div>' + pin[0])).toBeGreaterThan(0);
    expect(page.indexOf(pin[0])).toBeLessThan(page.indexOf('id="standing-orders-workspace-data"'));
    expect(page.indexOf(pin[0])).toBeLessThan(page.indexOf("s.type='module'"));
    expect(scripts.filter(([, , body]) => body!.includes("c.scrollTop=c.scrollHeight"))).toHaveLength(1);
    // Sensitive page keeps its one executable script (data + 1 body script) and still scrolls after k-js.
    const sensitivePage = htmlString(browserWorkspaceDocument(document, { ...chat, sensitive: true } as BrowserWorkspace, "n0nce", "", html``, drawn));
    const sensitiveScripts = [...sensitivePage.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/g)];
    expect(sensitiveScripts).toHaveLength(2);
    expect(sensitiveScripts[1]![2]).toContain("c.scrollTop=c.scrollHeight");
    expect(sensitiveScripts[1]![2]!.indexOf("classList.add('k-js')")).toBeLessThan(sensitiveScripts[1]![2]!.indexOf("c.scrollTop=c.scrollHeight"));
    // Non-conversation pages and undrawn pages omit the snippet.
    const work = htmlString(browserWorkspaceDocument(document, { sensitive: false, conversation: null, view: { kind: "work" } } as unknown as BrowserWorkspace, "n0nce", "", html``, drawn));
    expect(work).not.toContain("c.scrollTop=c.scrollHeight");
    const undrawn = htmlString(browserWorkspaceDocument(document, chat, "n0nce", ""));
    expect(undrawn).not.toContain("c.scrollTop=c.scrollHeight");
    for (const other of [sensitivePage, work, undrawn]) expect(other).not.toContain('rel="expect"');
  });
});

/** Raw bytes as sent: node:http never decodes a body (fetch would). */
function get(base: string, path: string, headers: Record<string, string> = {}, method = "GET"): Promise<{ status: number; headers: IncomingHttpHeaders; body: Buffer }> {
  return new Promise((done, failed) => {
    const req = httpRequest(`${base}${path}`, { method, headers }, response => {
      const chunks: Buffer[] = [];
      response.on("data", chunk => chunks.push(chunk as Buffer));
      response.on("end", () => done({ status: response.statusCode ?? 0, headers: response.headers, body: Buffer.concat(chunks) }));
    });
    req.on("error", failed);
    req.end();
  });
}
const sha = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");
/** A private folder, as the kept builds must be (owner-only). */
const privateDir = (path: string) => { mkdirSync(path, { recursive: true, mode: 0o700 }); chmodSync(path, 0o700); return path; };

/**
 * An earlier build as browser-build.mjs writes one, in a retained-assets folder: its manifest names one bundle. `br`
 * overrides what the brotli copy holds (a planted copy), with a manifest that agrees with it.
 */
function oldBuild(cache: string, text: string, ageMinutes: number, over: { br?: Buffer; identity?: boolean } = {}): { id: string; path: string; body: Buffer; dir: string } {
  const body = Buffer.from(`/* ${text} */ console.log(${JSON.stringify(text)});`);
  const file = `workspace.${sha(body)}.js`;
  const br = brotliCompressSync(over.br ?? body), gz = gzipSync(body);
  const manifest = Buffer.from(JSON.stringify({ schemaVersion: 1, assets: { "workspace.js": { file, sha256: sha(body), bytes: body.length,
    br: { sha256: sha(br), bytes: br.length }, ...(over.br === undefined ? { gzip: { sha256: sha(gz), bytes: gz.length } } : {}) } } }));
  const id = sha(manifest).slice(0, 16);
  const dir = privateDir(join(privateDir(cache), id));
  writeFileSync(join(dir, "manifest.json"), manifest);
  if (over.identity !== false) writeFileSync(join(dir, file), body);
  writeFileSync(join(dir, `${file}.br`), br);
  if (over.br === undefined) writeFileSync(join(dir, `${file}.gz`), gz);
  const at = new Date(Date.now() - ageMinutes * 60_000);
  utimesSync(dir, at, at);
  return { id, path: `/assets/${file}`, body, dir };
}
/** This build's id in a retained-assets folder: its manifest's hash. */
const currentId = () => sha(readFileSync(join(import.meta.dirname, "..", "dist", "browser", "manifest.json"))).slice(0, 16);

describe("the browser bundles", () => {
  let server: Server, base = "", retained: RetainedBrowserAssets | null = null;
  const temp = mkdtempSync(join(tmpdir(), "browser-assets-"));
  beforeAll(async () => {
    server = createServer((request, response) => {
      const path = new URL(request.url ?? "/", "http://local").pathname;
      if (!serveBrowserAsset(request, response, path, retained)) { response.writeHead(418); response.end(); }
    });
    await new Promise<void>(ready => server.listen(0, "127.0.0.1", ready));
    const address = server.address();
    base = `http://127.0.0.1:${typeof address === "object" && address !== null ? address.port : 0}`;
  });
  afterAll(async () => { await new Promise(done => server.close(done)); rmSync(temp, { recursive: true, force: true }); });

  test("a page names this build's bundles by content hash; each is kept for good, in the encoding asked for, with the same bytes", async () => {
    expect(browserAssetsAvailable()).toBe(true);
    const script = browserAssetPath("workspace.js"), sheet = browserAssetPath("workspace.css");
    expect(script).toMatch(/^\/assets\/workspace\.[0-9a-f]{64}\.js$/);
    expect(sheet).toMatch(/^\/assets\/workspace\.[0-9a-f]{64}\.css$/);
    expect(browserAssetPath("terminal.js")).toMatch(/^\/assets\/terminal\.[0-9a-f]{64}\.js$/);
    const page = htmlString(browserWorkspaceDocument(html`<html><head></head><body><main>x</main></body></html>`, { sensitive: false } as unknown as BrowserWorkspace, "n0nce", ""));
    expect(page).toContain(`<script type="module" src="${script}" nonce="n0nce"></script>`);
    expect(page).toContain(`<link rel="stylesheet" href="${sheet}">`);
    expect(page).not.toContain('"/assets/workspace.js"');

    const plain = await get(base, script);
    expect(plain.status).toBe(200);
    // The name is the content's own digest.
    expect(script).toBe(`/assets/workspace.${sha(plain.body)}.js`);
    const tags: Record<string, string> = {};
    // [Accept-Encoding, the encoding sent]
    for (const [accept, sent] of [["gzip, deflate, br, zstd", "br"], ["gzip", "gzip"], ["br;q=0, gzip", "gzip"], ["*", "br"], ["gzip;q=0, *;q=0.5", "br"], ["", "identity"], ["identity", "identity"],
      ["br;q=0, gzip;q=0", "identity"], ["identity;q=0, gzip", "gzip"], ["*;q=0, identity", "identity"]] as const) {
      const answer = await get(base, script, accept === "" ? {} : { "accept-encoding": accept });
      expect(answer.status, accept).toBe(200);
      expect(answer.headers["content-encoding"] ?? "identity", accept).toBe(sent);
      expect(answer.headers["cache-control"]).toBe("public, max-age=31536000, immutable");
      expect(answer.headers["vary"]).toBe("Accept-Encoding");
      expect(answer.headers["content-type"]).toBe("text/javascript; charset=utf-8");
      expect(answer.headers["content-security-policy"]).toBe("default-src 'none'");
      expect(answer.headers["x-content-type-options"]).toBe("nosniff");
      expect(Number(answer.headers["content-length"])).toBe(answer.body.length);
      const decoded = sent === "br" ? brotliDecompressSync(answer.body) : sent === "gzip" ? gunzipSync(answer.body) : answer.body;
      expect(decoded.equals(plain.body), accept).toBe(true);
      if (sent !== "identity") expect(answer.body.length).toBeLessThan(plain.body.length / 2);
      // A strong validator: the digest of the bytes this encoding actually sends.
      expect(answer.headers["etag"]).toBe(`"${sha(answer.body).slice(0, 32)}"`);
      tags[sent] = String(answer.headers["etag"]);
    }
    expect(new Set(Object.values(tags)).size).toBe(3);
    expect((await get(base, script, { "accept-encoding": "br", "if-none-match": tags["br"]! })).status).toBe(304);
    expect((await get(base, script, { "accept-encoding": "gzip", "if-none-match": tags["br"]! })).status).toBe(200);
    expect((await get(base, script, { "if-none-match": `W/${tags["identity"]!}` })).status).toBe(304);
    // Nothing it may take: 406, never the bytes uncompressed against its word.
    for (const accept of ["br;q=0, gzip;q=0, identity;q=0", "*;q=0", "zstd, identity;q=0"]) {
      const refused = await get(base, script, { "accept-encoding": accept });
      expect([refused.status, refused.headers["cache-control"], refused.headers["vary"]], accept).toEqual([406, "no-store", "Accept-Encoding"]);
    }
    const head = await get(base, sheet, { "accept-encoding": "br" }, "HEAD");
    expect([head.status, head.headers["content-encoding"], head.headers["content-type"], head.body.length]).toEqual([200, "br", "text/css; charset=utf-8", 0]);
    expect(Number(head.headers["content-length"])).toBe((await get(base, sheet, { "accept-encoding": "br" })).body.length);
  });

  test("the split workspace: a page preloads the chunks it needs, under its own nonce, and each is served only under the name its bytes prove", async () => {
    const atOnce = browserPreloadPaths([]);
    expect(atOnce.length).toBeGreaterThan(0);
    const flow = browserPreloadPaths(["flow"]).filter(path => !atOnce.includes(path));
    expect(flow.some(path => /^\/assets\/chunk-flow-view\.[0-9a-f]{64}\.js$/.test(path))).toBe(true);
    const doc = (workspace: object) => htmlString(browserWorkspaceDocument(html`<html><head></head><body><main>x</main></body></html>`, workspace as unknown as BrowserWorkspace, "n0nce", ""));
    const flowPage = doc({ sensitive: false, view: { kind: "flow" } });
    for (const path of [...atOnce, ...flow]) expect(flowPage).toContain(`<link rel="modulepreload" href="${path}" nonce="n0nce">`);
    // A password page names them too (the bundle would import them the moment it ran).
    const sensitive = doc({ sensitive: true, view: { kind: "flow" } });
    for (const path of [...atOnce, ...flow]) expect(sensitive).toContain(`<link rel="modulepreload" href="${path}" nonce="n0nce">`);
    // Every chunk the bundle (or a chunk) imports is one this server serves, by the digest of its bytes, kept for good.
    const seen = new Set<string>(), queue = [browserAssetPath("workspace.js")];
    while (queue.length > 0) {
      const path = queue.shift()!;
      const answer = await get(base, path, { "accept-encoding": "br" });
      expect([answer.status, answer.headers["cache-control"]], path).toEqual([200, "public, max-age=31536000, immutable"]);
      const text = brotliDecompressSync(answer.body).toString("utf8");
      if (path.includes("/chunk-")) expect(path, "named by its digest").toBe(`/assets/${/chunk-[a-z0-9-]+/.exec(path)![0]}.${sha(text)}.js`);
      for (const [, file] of text.matchAll(/["']\.\/(chunk-[a-z0-9-]+\.[0-9a-f]{64}\.js)["']/g)) if (!seen.has(file!)) { seen.add(file!); queue.push(`/assets/${file}`); }
    }
    expect([...seen].some(file => file.startsWith("chunk-flow-view."))).toBe(true);
    // A chunk name this build doesn't list is not served; a name not shaped like one is not this function's.
    expect((await get(base, `/assets/chunk-flow-view.${"0".repeat(64)}.js`)).status).toBe(404);
    for (const path of [`/assets/chunk-flow-view.${"A".repeat(64)}.js`, "/assets/chunk-flow-view.js", `/assets/chunk-../x.${"0".repeat(64)}.js`,
      `/assets/chunk-roadmap.${"A".repeat(64)}.css`, "/assets/chunk-roadmap.css"])
      expect((await get(base, path)).status, path).toBe(418);
  });

  test("lazy view CSS (Roadmap) stays out of shared workspace.css and links only on /roadmap and /roadmap/:id", async () => {
    expect(browserStylePaths([])).toEqual([]);
    expect(browserStylePaths(["views"])).toEqual([]);
    const libraryStyles = browserStylePaths(["library"]);
    expect(libraryStyles).toHaveLength(1);
    expect(browserStylePaths(["library-item"])).toEqual(libraryStyles);
    for (const part of ["library", "library-item"] as const) {
      const chunks = browserPreloadPaths([part]).filter(path => path.includes("/chunk-library-"));
      expect(chunks).toHaveLength(1);
      for (const other of ["views", "more-views", "chat", "settings", "task"] as const) {
        expect(browserPreloadPaths([other])).not.toContain(chunks[0]);
        expect(browserStylePaths([other])).not.toContain(libraryStyles[0]);
      }
    }
    const roadmapStyles = browserStylePaths(["roadmap"]);
    expect(roadmapStyles).toHaveLength(1);
    expect(roadmapStyles[0]).toMatch(/^\/assets\/chunk-roadmap\.[0-9a-f]{64}\.css$/);
    expect(browserStylePaths(["roadmap-item"])).toEqual(roadmapStyles);

    const flowStyles = browserStylePaths(["flow"]);
    expect(flowStyles).toEqual([expect.stringMatching(/^\/assets\/chunk-flow-view\.[0-9a-f]{64}\.css$/)]);
    expect(browserStylePaths(["flows"])).toEqual([]);

    const sheetCss = brotliDecompressSync((await get(base, browserAssetPath("workspace.css"), { "accept-encoding": "br" })).body).toString("utf8");
    expect(sheetCss).not.toContain(".rm-page");
    expect(sheetCss).not.toContain(".rm-board");
    expect(sheetCss).not.toContain(".fl-step-h");
    expect(sheetCss).not.toContain(".react-flow__");

    const rmAsset = await get(base, roadmapStyles[0]!, { "accept-encoding": "br" });
    expect([rmAsset.status, rmAsset.headers["content-encoding"], rmAsset.headers["content-type"], rmAsset.headers["cache-control"]]).toEqual([
      200, "br", "text/css; charset=utf-8", "public, max-age=31536000, immutable",
    ]);
    const rmCss = brotliDecompressSync(rmAsset.body).toString("utf8");
    expect(roadmapStyles[0]).toBe(`/assets/chunk-roadmap.${sha(rmCss)}.css`);
    expect(rmCss).toContain(".rm-page");
    expect((await get(base, `/assets/chunk-roadmap.${"0".repeat(64)}.css`)).status).toBe(404);

    const env = { now: 1, zone: "UTC", locale: "en-US", width: 390 };
    const drawn = { markup: reactMarkup('<div class="so-workspace">drawn</div>'), env };
    const workDoc = htmlString(browserWorkspaceDocument(html`<html><head><meta charset="utf-8"><title>Work</title></head><body><main>x</main></body></html>`,
      { sensitive: false, view: { kind: "work" } } as unknown as BrowserWorkspace, "n0nce", "", html``, drawn));
    expect(workDoc).not.toContain(roadmapStyles[0]!);

    for (const kind of ["roadmap", "roadmap-item"] as const) {
      const rmDoc = htmlString(browserWorkspaceDocument(html`<html><head><meta charset="utf-8"><title>Roadmap</title></head><body><main>x</main></body></html>`,
        { sensitive: false, view: { kind } } as unknown as BrowserWorkspace, "n0nce", "", html``, drawn));
      const head = rmDoc.slice(0, rmDoc.indexOf("</head>"));
      const sheetTag = `<link rel="stylesheet" href="${roadmapStyles[0]!}">`;
      expect(head, kind).toContain(sheetTag);
      expect(head.indexOf(sheetTag), `${kind} stylesheet before FETCH_NOW`).toBeLessThan(head.indexOf("window.__soFetchScripts()"));
    }
  });

  test("only a build manifest's own files are served; the fixed names stay uncached", async () => {
    const script = browserAssetPath("workspace.js");
    expect((await get(base, `/assets/workspace.${"0".repeat(64)}.js`)).status).toBe(404);
    expect((await get(base, `/assets/workspace.${"0".repeat(64)}.js`)).headers["cache-control"]).toBe("no-store");
    expect((await get(base, script.replace(/\.js$/, ".css"))).status).toBe(404);
    // Never a path: anything not shaped like a bundle's name is not this function's (the route table never sends it).
    for (const path of [`${script}.br`, `${script}.gz`, "/assets/manifest.json", "/assets/../package.json", "/assets/%2e%2e/package.json", `/assets/workspace.${"A".repeat(64)}.js`,
      "/assets/workspace.0123456789abcdef.js", "/assets/x/workspace.js"])
      expect((await get(base, path)).status, path).toBe(418);
    expect((await get(base, script, {}, "POST")).status).toBe(405);
    // A page from before hashed names still loads this build's bundle, uncached, as it always did.
    const fixed = await get(base, "/assets/workspace.js", { "accept-encoding": "br" });
    expect([fixed.status, fixed.headers["cache-control"], fixed.headers["content-encoding"]]).toEqual([200, "no-store", undefined]);
    expect(fixed.body.equals((await get(base, script)).body)).toBe(true);
    expect((await get(base, "/assets/THIRD_PARTY_NOTICES.txt")).headers["cache-control"]).toBe("no-store");
  });

  test("after an upgrade a tab still loads its earlier build's bundle; the oldest builds go, and a file that doesn't prove its name is never served", async () => {
    const cache = privateDir(join(temp, "browser-assets"));
    const builds = [1, 2, 3, 4, 5].map(age => oldBuild(cache, `build ${age}`, age * 10));
    // A folder whose name isn't its manifest's hash is not that build.
    const misnamed = oldBuild(join(temp, "elsewhere"), "misnamed", 1);
    privateDir(join(cache, "0123456789abcdef"));
    for (const name of readdirSync(misnamed.dir)) writeFileSync(join(cache, "0123456789abcdef", name), readFileSync(join(misnamed.dir, name)));

    retained = retainBrowserAssets(cache);
    const kept = readdirSync(cache).filter(name => /^[0-9a-f]{16}$/.test(name));
    expect(kept).toHaveLength(RETAINED_BUILDS);
    // This build (copied in, private) and the newest earlier ones; the oldest are gone.
    const current = currentId();
    expect(lstatSync(join(cache, current)).mode & 0o777).toBe(0o700);
    expect(JSON.parse(readFileSync(join(cache, current, "manifest.json"), "utf8")).assets["workspace.js"].file).toBe(browserAssetPath("workspace.js").slice("/assets/".length));
    expect(kept.sort()).toEqual([current, "0123456789abcdef", builds[0]!.id, builds[1]!.id].sort());
    expect(existsSync(builds[4]!.dir)).toBe(false);

    const old = await get(base, builds[0]!.path, { "accept-encoding": "br" });
    expect([old.status, old.headers["content-encoding"], old.headers["cache-control"]]).toEqual([200, "br", "public, max-age=31536000, immutable"]);
    expect(brotliDecompressSync(old.body).equals(builds[0]!.body)).toBe(true);
    expect((await get(base, builds[1]!.path)).body.equals(builds[1]!.body)).toBe(true);
    for (const gone of [builds[2]!, builds[4]!, misnamed]) expect((await get(base, gone.path)).status).toBe(404);

    // A second start of the same build keeps the same set; a file changed before it was ever read is not served (its
    // brotli copy, whole, still is).
    retained = retainBrowserAssets(cache);
    expect(readdirSync(cache).filter(name => /^[0-9a-f]{16}$/.test(name)).sort()).toEqual(kept.sort());
    const file = join(builds[0]!.dir, builds[0]!.path.slice("/assets/".length));
    writeFileSync(file, Buffer.from(readFileSync(file).toString("utf8").replace("build", "BUILD")));
    expect((await get(base, builds[0]!.path)).status).toBe(404);
    expect(brotliDecompressSync((await get(base, builds[0]!.path, { "accept-encoding": "br" })).body).equals(builds[0]!.body)).toBe(true);
    // This build is served from its own dist whatever the folder holds.
    expect((await get(base, browserAssetPath("workspace.js"))).status).toBe(200);
  });

  test("a planted build can't put other content under a bundle's name, even in a compressed copy its manifest vouches for", async () => {
    const cache = privateDir(join(temp, "planted"));
    const evil = Buffer.from("fetch('/steal?'+document.cookie)");
    // The brotli copy holds other code; the manifest's digests agree with it. Only the name speaks for the content.
    const swapped = oldBuild(cache, "honest", 1, { br: evil });
    const alone = oldBuild(cache, "no plain copy", 2, { br: evil, identity: false });
    retained = retainBrowserAssets(cache);
    expect(retained.has(swapped.path) && retained.has(alone.path)).toBe(true);
    const answer = await get(base, swapped.path, { "accept-encoding": "br" });
    // The planted copy fails its name; the plain copy that proves it is sent instead.
    expect([answer.status, answer.headers["content-encoding"]]).toEqual([200, undefined]);
    expect(answer.body.equals(swapped.body)).toBe(true);
    expect((await get(base, alone.path, { "accept-encoding": "br" })).status).toBe(404);
    expect((await get(base, alone.path, { "accept-encoding": "br, identity;q=0" })).status).toBe(406);
  });

  test("the kept-assets folder is confined: a link, a shared folder or a swapped folder is never written, touched, emptied or served through", async () => {
    const outside = privateDir(join(temp, "outside"));
    writeFileSync(join(outside, "keep.txt"), "mine");
    const outsideAt = new Date(Date.now() - 3_600_000);
    utimesSync(outside, outsideAt, outsideAt);
    const untouched = () => { expect(readdirSync(outside)).toEqual(["keep.txt"]); expect(Math.abs(lstatSync(outside).mtimeMs - outsideAt.getTime())).toBeLessThan(1); };

    // This build's own place is a planted link: the pass stops before touching it.
    const linkedHome = privateDir(join(temp, "linked-home"));
    symlinkSync(outside, join(linkedHome, currentId()));
    expect(retainBrowserAssets(linkedHome).size).toBe(0);
    untouched();

    // The folder itself is a link to a folder holding builds: nothing is written, removed or served through it.
    const target = privateDir(join(temp, "target"));
    for (const age of [1, 2, 3, 4, 5, 6]) oldBuild(target, `linked ${age}`, age);
    const before = readdirSync(target).sort();
    symlinkSync(target, join(temp, "linked"));
    expect(retainBrowserAssets(join(temp, "linked")).size).toBe(0);
    expect(readdirSync(target).sort()).toEqual(before);

    // A folder others may open is refused whole: no build is copied into it.
    const shared = privateDir(join(temp, "shared"));
    oldBuild(shared, "shared 1", 1);
    chmodSync(shared, 0o755);
    expect(retainBrowserAssets(shared).size).toBe(0);
    expect(existsSync(join(shared, currentId()))).toBe(false);

    // A kept build's folder swapped for a link after the pass (its files never read yet): refused at the moment of use.
    const cache = privateDir(join(temp, "swapped"));
    const build = oldBuild(cache, "swapped", 1);
    const copy = oldBuild(join(temp, "copy"), "swapped", 1);
    retained = retainBrowserAssets(cache);
    expect(retained.has(build.path)).toBe(true);
    renameSync(build.dir, join(temp, "moved-away"));
    symlinkSync(copy.dir, build.dir);
    expect((await get(base, build.path)).status).toBe(404);
    // A kept build's folder others may open: refused too.
    rmSync(build.dir);
    renameSync(join(temp, "moved-away"), build.dir);
    chmodSync(build.dir, 0o755);
    expect((await get(base, build.path)).status).toBe(404);
    chmodSync(build.dir, 0o700);
    expect((await get(base, build.path)).body.equals(build.body)).toBe(true);
  });
});
