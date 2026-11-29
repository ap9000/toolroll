import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { createServer, request as httpRequest, type IncomingHttpHeaders, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { brotliCompressSync, brotliDecompressSync, gunzipSync, gzipSync } from "node:zlib";
import { browserAssetPath, browserAssetsAvailable, browserWorkspaceDocument, retainBrowserAssets, RETAINED_BUILDS, serveBrowserAsset, type RetainedBrowserAssets } from "./browser-shell.js";
import type { BrowserWorkspace } from "./browser-workspace.js";
import { html, htmlString } from "./html.js";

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

/** An earlier build as browser-build.mjs writes one, in a retained-assets folder: its manifest names one bundle. */
function oldBuild(cache: string, text: string, ageMinutes: number): { id: string; path: string; body: Buffer } {
  const body = Buffer.from(`/* ${text} */ console.log(${JSON.stringify(text)});`);
  const file = `workspace.${sha(body).slice(0, 16)}.js`;
  const br = brotliCompressSync(body), gz = gzipSync(body);
  const manifest = Buffer.from(JSON.stringify({ schemaVersion: 1, assets: { "workspace.js": { file, sha256: sha(body), bytes: body.length,
    br: { sha256: sha(br), bytes: br.length }, gzip: { sha256: sha(gz), bytes: gz.length } } } }));
  const id = sha(manifest).slice(0, 16);
  const dir = join(cache, id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "manifest.json"), manifest);
  writeFileSync(join(dir, file), body); writeFileSync(join(dir, `${file}.br`), br); writeFileSync(join(dir, `${file}.gz`), gz);
  const at = new Date(Date.now() - ageMinutes * 60_000);
  utimesSync(dir, at, at);
  return { id, path: `/assets/${file}`, body };
}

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
    expect(script).toMatch(/^\/assets\/workspace\.[0-9a-f]{16}\.js$/);
    expect(sheet).toMatch(/^\/assets\/workspace\.[0-9a-f]{16}\.css$/);
    expect(browserAssetPath("terminal.js")).toMatch(/^\/assets\/terminal\.[0-9a-f]{16}\.js$/);
    const page = htmlString(browserWorkspaceDocument(html`<html><head></head><body><main>x</main></body></html>`, { sensitive: false } as unknown as BrowserWorkspace, "n0nce", ""));
    expect(page).toContain(`<script type="module" src="${script}" nonce="n0nce"></script>`);
    expect(page).toContain(`<link rel="stylesheet" href="${sheet}">`);
    expect(page).not.toContain('"/assets/workspace.js"');

    const plain = await get(base, script);
    expect(plain.status).toBe(200);
    expect(script).toContain(sha(plain.body).slice(0, 16));
    const tags = new Set<string>();
    // [Accept-Encoding, the encoding sent]
    for (const [accept, sent] of [["gzip, deflate, br, zstd", "br"], ["gzip", "gzip"], ["br;q=0, gzip", "gzip"], ["*", "br"], ["gzip;q=0, *;q=0.5", "br"], ["", "identity"], ["identity", "identity"], ["br;q=0, gzip;q=0", "identity"]] as const) {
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
      tags.add(`${sent} ${answer.headers["etag"]}`);
    }
    // One validator per encoding: a browser holding the brotli copy hears 304 only for brotli.
    const etags = Object.fromEntries([...tags].map(one => one.split(" ") as [string, string]));
    expect(new Set(Object.values(etags)).size).toBe(3);
    expect((await get(base, script, { "accept-encoding": "br", "if-none-match": etags["br"]! })).status).toBe(304);
    expect((await get(base, script, { "accept-encoding": "gzip", "if-none-match": etags["br"]! })).status).toBe(200);
    expect((await get(base, script, { "if-none-match": `W/${etags["identity"]!}` })).status).toBe(304);
    const head = await get(base, sheet, { "accept-encoding": "br" }, "HEAD");
    expect([head.status, head.headers["content-encoding"], head.headers["content-type"], head.body.length]).toEqual([200, "br", "text/css; charset=utf-8", 0]);
    expect(Number(head.headers["content-length"])).toBe((await get(base, sheet, { "accept-encoding": "br" })).body.length);
  });

  test("only a build manifest's own files are served; the fixed names stay uncached", async () => {
    const script = browserAssetPath("workspace.js");
    expect((await get(base, "/assets/workspace.0123456789abcdef.js")).status).toBe(404);
    expect((await get(base, "/assets/workspace.0123456789abcdef.js")).headers["cache-control"]).toBe("no-store");
    expect((await get(base, script.replace(/\.js$/, ".css"))).status).toBe(404);
    // Never a path: anything not shaped like a bundle's name is not this function's (the route table never sends it).
    for (const path of [`${script}.br`, `${script}.gz`, "/assets/manifest.json", "/assets/../package.json", "/assets/%2e%2e/package.json", "/assets/workspace.0123456789ABCDEF.js", "/assets/x/workspace.js"])
      expect((await get(base, path)).status, path).toBe(418);
    expect((await get(base, script, {}, "POST")).status).toBe(405);
    // A page from before hashed names still loads this build's bundle, uncached, as it always did.
    const fixed = await get(base, "/assets/workspace.js", { "accept-encoding": "br" });
    expect([fixed.status, fixed.headers["cache-control"], fixed.headers["content-encoding"]]).toEqual([200, "no-store", undefined]);
    expect(fixed.body.equals((await get(base, script)).body)).toBe(true);
    expect((await get(base, "/assets/THIRD_PARTY_NOTICES.txt")).headers["cache-control"]).toBe("no-store");
  });

  test("after an upgrade a tab still loads its earlier build's bundle; the oldest builds go, and a changed file is never served", async () => {
    const cache = join(temp, "browser-assets");
    const builds = [1, 2, 3, 4, 5].map(age => oldBuild(cache, `build ${age}`, age * 10));
    // A folder whose name isn't its manifest's hash is not that build.
    const misnamed = oldBuild(join(temp, "elsewhere"), "misnamed", 1);
    mkdirSync(join(cache, "0123456789abcdef"));
    for (const name of readdirSync(join(temp, "elsewhere", misnamed.id))) writeFileSync(join(cache, "0123456789abcdef", name), readFileSync(join(temp, "elsewhere", misnamed.id, name)));

    retained = retainBrowserAssets(cache);
    const kept = readdirSync(cache).filter(name => /^[0-9a-f]{16}$/.test(name));
    expect(kept).toHaveLength(RETAINED_BUILDS);
    // This build (copied in) and the newest earlier ones; the oldest are gone.
    const current = kept.find(name => !builds.some(one => one.id === name) && name !== "0123456789abcdef")!;
    expect(JSON.parse(readFileSync(join(cache, current, "manifest.json"), "utf8")).assets["workspace.js"].file).toBe(browserAssetPath("workspace.js").slice("/assets/".length));
    expect(kept.sort()).toEqual([current, "0123456789abcdef", builds[0]!.id, builds[1]!.id].sort());
    expect(existsSync(join(cache, builds[4]!.id))).toBe(false);

    const old = await get(base, builds[0]!.path, { "accept-encoding": "br" });
    expect([old.status, old.headers["content-encoding"], old.headers["cache-control"]]).toEqual([200, "br", "public, max-age=31536000, immutable"]);
    expect(brotliDecompressSync(old.body).equals(builds[0]!.body)).toBe(true);
    expect((await get(base, builds[1]!.path)).body.equals(builds[1]!.body)).toBe(true);
    for (const gone of [builds[2]!, builds[4]!, misnamed]) expect((await get(base, gone.path)).status).toBe(404);

    // A second start of the same build keeps the same set; a file changed before it was ever read is not served (its
    // brotli copy, whole, still is). Bytes already verified are served as verified.
    retained = retainBrowserAssets(cache);
    expect(readdirSync(cache).filter(name => /^[0-9a-f]{16}$/.test(name)).sort()).toEqual(kept.sort());
    const file = join(cache, builds[0]!.id, builds[0]!.path.slice("/assets/".length));
    writeFileSync(file, Buffer.from(readFileSync(file).toString("utf8").replace("build", "BUILD")));
    expect((await get(base, builds[0]!.path)).status).toBe(404);
    expect(brotliDecompressSync((await get(base, builds[0]!.path, { "accept-encoding": "br" })).body).equals(builds[0]!.body)).toBe(true);
    // This build is served from its own dist whatever the folder holds.
    expect((await get(base, browserAssetPath("workspace.js"))).status).toBe(200);

    // A link where the folder should be is not followed: nothing is written, removed or served through it.
    const target = join(temp, "target");
    for (const age of [1, 2, 3, 4, 5, 6]) oldBuild(target, `linked ${age}`, age);
    const before = readdirSync(target).sort();
    symlinkSync(target, join(temp, "linked"));
    expect(retainBrowserAssets(join(temp, "linked")).size).toBe(0);
    expect(readdirSync(target).sort()).toEqual(before);
  });
});
