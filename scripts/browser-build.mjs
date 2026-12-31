#!/usr/bin/env node
/** Build a self-contained browser client. No CDN, provider token, or runtime loader. */
import { build, transform } from "esbuild";
import { createHash } from "node:crypto";
import { mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { brotliCompress, constants as zlib, gzip } from "node:zlib";
import { promisify } from "node:util";
const brotliCompressAsync = promisify(brotliCompress);
const gzipAsync = promisify(gzip);
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const outdir = join(root, "dist", "browser");
// --development: React's development build, unminified, for the hydration check (scripts/hydration-check.mjs), which
// reads React's own warnings for markup the server and the browser drew differently. Never shipped.
const development = process.argv.includes("--development");
const mode = { minify: !development, define: { "process.env.NODE_ENV": development ? '"development"' : '"production"' } };

// Styles rendered inside one component, including on the server. Keep the picker CSS in its
// on-demand module and the saved rows in Settings without adding a request to first paint.
for (const [name, file] of [["__SO_MODEL_STEPS__", "model-steps"], ["__SO_MODEL_PICKER__", "model-effort-picker"]]) {
  const source = await readFile(join(root, "src/browser/models", file + ".css"), "utf8");
  mode.define[name] = JSON.stringify((await transform(source, { loader: "css", minify: mode.minify })).code);
}

// Split views whose stylesheet stays out of shared workspace.css: built with esbuild into a content-hashed CSS chunk
// (`chunk-<name>.<sha256>.css`), linked in <head> and preloaded only on pages showing one of `parts` (browser-shell.ts),
// and attached before render on in-place loads (e.g. roadmap-shared.tsx ensureRoadmapStyles).
const LAZY_STYLES = {
  canvas: { source: "src/browser/canvas/canvas.css", parts: [], define: "__SO_CANVAS_CSS__" },
  "workflow-picker": { source: "src/browser/workflow-picker.css", parts: [], define: "__SO_WORKFLOW_PICKER_CSS__" },
  "flow-view": { source: "src/browser/views/flow-view.css", parts: ["flow"], define: "__SO_FLOW_VIEW_CSS__" },
  "workflow-blocks": { source: "src/browser/views/workflow-blocks.css", parts: [], define: "__SO_WORKFLOW_BLOCKS_CSS__" },
  "kit-gallery": { source: "src/browser/views/kit-gallery.css", parts: ["kit-gallery"], define: "__SO_KIT_GALLERY_CSS__" },
  library: { source: "src/browser/views/library.css", parts: ["library", "library-item"], define: "__SO_LIBRARY_CSS__" },
  roadmap: { source: "src/browser/views/roadmap.css", parts: ["roadmap", "roadmap-item"], define: "__SO_ROADMAP_CSS__" },
  "decide-deck": { source: "src/browser/views/decide-deck.css", parts: ["decide-deck"], define: "__SO_DECIDE_DECK_CSS__" },
  "for-you": { source: "src/browser/views/for-you.css", parts: ["for-you"], define: "__SO_FOR_YOU_CSS__" },
  "direct-chat": { source: "src/browser/views/direct-chat.css", parts: ["direct-chat"], define: "__SO_DIRECT_CHAT_CSS__" },
};

// Remove stale bundles produced by an earlier entry point or compiler config.
await rm(outdir, { recursive: true, force: true });
await mkdir(outdir, { recursive: true });
const lazyStyleChunks = {};
const lazyStyles = {};
const lazyStyleDefines = {};
for (const [name, spec] of Object.entries(LAZY_STYLES)) {
  const cssBuild = await build({
    absWorkingDir: root,
    entryPoints: { [name]: spec.source },
    outdir,
    bundle: true,
    preserveSymlinks: true,
    minify: mode.minify,
    sourcemap: false,
    charset: "utf8",
    legalComments: "eof",
    write: false,
    logLevel: "info",
  });
  const out = cssBuild.outputFiles.find(file => file.path.endsWith(".css"));
  if (out === undefined) throw new Error(`browser build: lazy stylesheet ${name} (${spec.source}) produced no CSS output`);
  const bytes = Buffer.from(out.contents);
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const file = `chunk-${name}.${sha256}.css`;
  lazyStyleChunks[file] = { name: `${name}.css`, bytes, sha256 };
  lazyStyleDefines[spec.define] = JSON.stringify(`/assets/${file}`);
  for (const part of spec.parts) (lazyStyles[part] ??= []).push(file);
}
const browserOptions = {
  absWorkingDir: root,
  outdir,
  bundle: true,
  // A checkout that links the plane's shared dependencies resolves through its own node_modules links, never by
  // listing the shared copy (a fenced build may look up, not list, its folder). The bundle is byte-identical.
  preserveSymlinks: true,
  format: "esm",
  platform: "browser",
  target: ["es2022"],
  jsx: "automatic",
  tsconfig: "tsconfig.browser.json",
  minify: mode.minify,
  sourcemap: false,
  charset: "utf8",
  legalComments: "eof",
  metafile: true,
  define: { ...mode.define, ...lazyStyleDefines },
  banner: { js: "/*! Third-party notices: /assets/THIRD_PARTY_NOTICES.txt */" },
  logLevel: "info",
};
// The workspace splits (src/browser/lazy-views.tsx): the workspace's views, Settings, the flow pages, the other pages, the Flows canvas, a result, the Live grid and
// team chat are chunks of their own, imported by the page's own module script. Live mode's terminal stays one
// file of its own.
const result = await build({ ...browserOptions, entryPoints: { workspace: "src/browser/app.tsx" }, splitting: true, chunkNames: "chunk-[name]-[hash]", write: false });
const terminalBuild = await build({ ...browserOptions, entryPoints: { terminal: "src/browser/terminal-app.tsx" } });
// The server's schemas never reach a browser bundle: one Settings view importing a module that defines zod schemas put
// 450 KB of zod on every page with a view. A browser module imports names and types, never a schema module.
for (const built of [result, terminalBuild]) {
  const zod = Object.keys(built.metafile.inputs).find(input => /node_modules[\\/]zod[\\/]/.test(input));
  if (zod !== undefined) throw new Error(`browser build: a browser bundle imports zod (${zod}); import the names it needs from a module without schemas`);
}

// Each chunk is named by the full SHA-256 of its exact bytes (`chunk-<view>.<digest>.js`), as the bundles are below:
// the server serves a file only under the name its bytes prove. A file's bytes name the chunks it imports, so a chunk is
// named after every chunk it imports has its final name (the import graph has no cycles: esbuild's chunks never import
// an entry point). The workspace entry keeps its plain name here and is hashed with the other bundles below.
const LAZY_VIEWS = {
  "src/browser/views/whats-new-view.tsx": "whats-new",
  "src/browser/views/general-view.tsx": "general",
  "src/browser/views/search-view.tsx": "search",
  "src/browser/views/appearance-view.tsx": "appearance",
  "src/browser/views/kit-gallery.tsx": "kit-gallery",
  "src/browser/views/library-view.tsx": "library", "src/browser/views/library-item.tsx": "library-item",
  "src/browser/views/bundle.ts": "views", "src/browser/views/more-views.ts": "more-views", "src/browser/views/task-view.tsx": "task", "src/browser/views/settings-view.tsx": "settings", "src/browser/views/flows-extra-view.tsx": "flows", "src/browser/views/pages-bundle.ts": "pages", "src/browser/views/flow-view.tsx": "flow", "src/browser/views/result-view.tsx": "result", "src/browser/views/agents-live-view.tsx": "agents-live", "src/browser/team-chat.tsx": "team-chat", "src/browser/chat-parts.tsx": "chat", "src/browser/views/roadmap-view.tsx": "roadmap", "src/browser/views/roadmap-detail.tsx": "roadmap-item", "src/browser/views/decide-deck.tsx": "decide-deck", "src/browser/needs-list.tsx": "for-you", "src/browser/views/archive-view.tsx": "archive", "src/browser/views/direct-chat-view.tsx": "direct-chat" };
const chunks = {};
const lazy = {};
let workspaceImports = [];
const BANNER = "/*! Third-party notices: /assets/THIRD_PARTY_NOTICES.txt */";
// A file's name: metafile paths are relative with "/", outputFiles' are absolute with the platform's separator (a
// backslash on Windows), so both go through the platform's basename, which on Windows splits on either.
const base = path => basename(path);

/** Every piece is in core, so the minified imports that open a file name core once per piece. Joins the ones that name
 * the same file, in the order the files are first named, so they still load and run in the same order. */
function oneImportPerFile(text) {
  const opening = /^(?:import\{[^{}]*\}from"[^"]+";)+/.exec(text)?.[0] ?? "";
  const names = new Map();
  for (const [, list, file] of opening.matchAll(/import\{([^{}]*)\}from"([^"]+)";/g)) names.set(file, [...(names.get(file) ?? []), list]);
  return [...names].map(([file, lists]) => `import{${lists.join(",")}}from"${file}";`).join("") + text.slice(opening.length);
}

/**
 * The chunks the workspace bundle imports at once arrive together on every page, so they are one file, `chunk-core`.
 * esbuild splits shared code by which entry points reach it, and the split views cut it into a dozen pieces, several
 * under a kilobyte: over HTTP/1.1's six connections each is a round trip of its own (on the phone profile the last of
 * them landed some 60-120 ms after the bytes could have). A second esbuild pass joins the pieces (each piece's exports
 * kept, renamed `p<n>$<name>`, the pieces in the order the bundle imports them, so they run in the same order), and a
 * third points every other file's imports of a piece at core's renamed exports. Returns each JS file's text and the
 * chunks it imports (import-statement or dynamic-import), by pass-one name.
 */
async function joinAtOnce(built) {
  const meta = new Map(Object.entries(built.metafile.outputs).map(([path, info]) => [base(path), info]));
  const text = new Map(built.outputFiles.filter(file => file.path.endsWith(".js")).map(file => [base(file.path), file.text.startsWith(BANNER) ? file.text.slice(BANNER.length).trimStart() : file.text]));
  const importsOf = name => (meta.get(name)?.imports ?? []).filter(one => !one.external).map(one => ({ path: base(one.path), kind: one.kind }));
  const pieces = [];
  const visit = name => { for (const one of importsOf(name)) if (one.kind === "import-statement" && !pieces.includes(one.path)) { pieces.push(one.path); visit(one.path); } };
  visit("workspace.js");
  const index = new Map(pieces.map((piece, at) => [piece, at]));
  // Inline the shared form renderer into each Settings entry. Each page needs one request,
  // and only the open gallery gets the picker. Contexts stay in core.
  const formSources = new Set(["src/browser/views/settings-form.tsx", "src/browser/views/settings-area-view.tsx"]);
  const forms = [...meta].find(([name, info]) => !index.has(name) && !info.entryPoint && info.inputs["src/browser/views/settings-form.tsx"]
    && Object.keys(info.inputs).every(source => formSources.has(source)))?.[0];
  const inline = new Set([forms]);
  for (const [name, info] of meta) {
    const sources = Object.keys(info.inputs);
    if (!index.has(name) && !info.entryPoint && sources.length > 0 && sources.every(source =>
        ["src/claude-efforts.ts", "src/oauth-names.ts", "src/tool-connection.ts", "src/browser/canvas/attached.tsx", "src/browser/canvas/pane.ts", "src/browser/crew-act.ts", "src/browser/direct-chat/markdown.tsx", "src/browser/direct-chat/turbo-words.ts",
          "src/browser/kept-text.ts", "src/browser/lazy-style.ts", "src/browser/line-steer.tsx", "src/browser/result-proof.tsx", "src/browser/views/file-overlap.tsx", "src/browser/workflow-button.tsx", "src/browser/workflow-pages.ts", "src/browser/workflow-picker.tsx", "src/secret-shapes.ts"].includes(source))) inline.add(name);
  }
  const exportsOf = piece => meta.get(piece)?.exports ?? [];
  const CORE = "chunk-core-JOINED00.js";
  const chunkPath = /^\.\/(chunk-[A-Za-z0-9-]+\.js)$/;
  const outOf = async (contents, name, piece) => {
    const out = await build({ ...browserOptions, outdir: undefined, banner: undefined, splitting: false, write: false, metafile: true, logLevel: "error",
      stdin: { contents, sourcefile: name, resolveDir: outdir, loader: "js" },
      plugins: [{
        name: "join-at-once",
        setup(builder) {
          builder.onResolve({ filter: /^\.\/chunk-/ }, args => {
            const target = chunkPath.exec(args.path)?.[1];
            if (target === undefined || (!index.has(target) && !inline.has(target))) return { path: args.path, external: true };
            if (args.kind === "dynamic-import") throw new Error(`browser build: ${name} imports ${target}, an inlined module, dynamically`);
            return { path: target, namespace: "piece" };
          });
          builder.onLoad({ filter: /.*/, namespace: "piece" }, args => {
            const contents = inline.has(args.path) ? text.get(args.path) : piece(args.path);
            if (contents === undefined) throw new Error(`browser build: ${name} imports ${args.path}, which pass one did not write`);
            return { contents, loader: "js", resolveDir: outdir };
          });
        },
      }] });
    const info = Object.values(out.metafile.outputs)[0];
    return { text: oneImportPerFile(out.outputFiles[0].text), imports: info.imports.filter(one => chunkPath.test(one.path)).map(one => ({ path: chunkPath.exec(one.path)[1], kind: one.kind })) };
  };
  // Core: every piece as pass one wrote it, its exports renamed by piece.
  const coreSource = pieces.map((piece, at) => exportsOf(piece).length === 0 ? `import "./${piece}";`
    : `export { ${exportsOf(piece).map(name => `${name} as p${at}$${name}`).join(", ")} } from "./${piece}";`).join("\n");
  const joined = new Map([[CORE, await outOf(coreSource, CORE, piece => text.get(piece))]]);
  // Everything else: a piece's import is core's renamed export.
  const toCore = piece => exportsOf(piece).length === 0 ? `import "./${CORE}";`
    : `export { ${exportsOf(piece).map(name => `p${index.get(piece)}$${name} as ${name}`).join(", ")} } from "./${CORE}";`;
  for (const name of text.keys()) if (!index.has(name) && !inline.has(name)) joined.set(name, await outOf(text.get(name), name, toCore));
  return { joined, entryOf: name => meta.get(name)?.entryPoint };
}

{
  const digest = bytes => createHash("sha256").update(bytes).digest("hex");
  const { joined, entryOf } = await joinAtOnce(result);
  const files = new Map(result.outputFiles.map(file => [base(file.path), file]));
  const outputsOf = name => (joined.get(name)?.imports ?? []).map(one => one.path);
  const staticOf = name => (joined.get(name)?.imports ?? []).filter(one => one.kind === "import-statement").map(one => one.path);
  const finalName = new Map();
  const naming = new Set();
  const rewrite = name => {
    let text = `${BANNER}\n${joined.get(name).text}`;
    for (const target of outputsOf(name)) text = text.split(`./${target}`).join(`./${nameOf(target)}`);
    return text;
  };
  const nameOf = name => {
    if (finalName.has(name)) return finalName.get(name);
    if (naming.has(name)) throw new Error(`browser build: chunk import cycle at ${name}`);
    naming.add(name);
    const text = rewrite(name);
    const view = /^chunk-(.+)-[A-Z0-9]{8}\.js$/.exec(name)?.[1];
    if (view === undefined || !/^[a-z0-9-]{1,40}$/.test(view)) throw new Error(`browser build: unexpected chunk ${name}`);
    const bytes = Buffer.from(text);
    const sha256 = digest(bytes);
    const file = `chunk-${view === "chunk" ? "shared" : view}.${sha256}.js`;
    finalName.set(name, file);
    chunks[file] = { name, bytes, sha256 };
    return file;
  };
  for (const name of files.keys()) if (name.startsWith("chunk-") && name.endsWith(".css")) throw new Error(`browser build: a split chunk has its own stylesheet (${name}); import shared CSS from the entry or register page-only CSS in LAZY_STYLES`);
  for (const name of joined.keys()) if (name.startsWith("chunk-")) nameOf(name);
  Object.assign(chunks, lazyStyleChunks);
  // The workspace entry, its chunk names final.
  await writeFile(join(outdir, "workspace.js"), rewrite("workspace.js"));
  await writeFile(join(outdir, "workspace.css"), Buffer.from(files.get("workspace.css").contents));
  // What a page fetches beside the bundle: the chunks the entry imports at once, and each lazy view's chunk with the
  // chunks it imports at once.
  const closure = (start, seen = new Set()) => { for (const one of staticOf(start)) if (!seen.has(one)) { seen.add(one); closure(one, seen); } return seen; };
  // Largest first: a page asks for them in this order, so over HTTP/1.1's six connections the big ones start in the
  // first round trip and the line stays full while the small ones follow.
  const largestFirst = (a, b) => chunks[b].bytes.length - chunks[a].bytes.length || a.localeCompare(b);
  workspaceImports = [...closure("workspace.js")].map(one => finalName.get(one)).sort(largestFirst);
  for (const name of joined.keys()) {
    const entry = entryOf(name);
    const view = entry === undefined ? undefined : LAZY_VIEWS[entry];
    if (view === undefined || !name.startsWith("chunk-")) continue;
    lazy[view] = [name, ...closure(name)].map(one => finalName.get(one)).filter(one => !workspaceImports.includes(one)).sort(largestFirst);
  }
  for (const view of Object.values(LAZY_VIEWS)) if (lazy[view] === undefined) throw new Error(`browser build: the ${view} view is not a chunk of its own`);
}

// The workspace drawn on the server (src/browser/ssr.tsx): the same React tree as the workspace bundle, as one Node
// bundle the console imports to put a page's first render in its document (src/workspace-ssr.ts). React and every
// view go in, so the package gains no runtime dependency; stylesheets are the browser bundle's, so they are left out.
const ssr = await build({
  absWorkingDir: root,
  entryPoints: ["src/browser/ssr.tsx"],
  outfile: join(root, "dist", "ssr-workspace.js"),
  bundle: true,
  preserveSymlinks: true,
  format: "esm",
  platform: "node",
  target: ["node22"],
  jsx: "automatic",
  tsconfig: "tsconfig.browser.json",
  minify: mode.minify,
  sourcemap: false,
  charset: "utf8",
  legalComments: "eof",
  metafile: true,
  // The ES module builds, as the browser bundle takes them: Node's default (main first) took lucide-react's CommonJS
  // build, which can't be tree-shaken, so every icon (~750 KB) went in. Each icon renders the same markup from either.
  mainFields: ["module", "main"],
  loader: { ".css": "empty" },
  define: { ...mode.define, ...Object.fromEntries(Object.values(LAZY_STYLES).map(spec => [spec.define, '""'])) },
  // React's Node server renderer requires Node built-ins (util, stream), which an ESM bundle has no `require` for.
  banner: { js: 'import { createRequire as __ssrCreateRequire } from "node:module"; const require = __ssrCreateRequire(import.meta.url); /*! Third-party notices: browser/THIRD_PARTY_NOTICES.txt */' },
  logLevel: "info",
});

// Tailwind (shadcn/ui components) compiles from src/browser/tailwind.css and
// is appended to the one workspace stylesheet, after the workspace's own rules.
{
  const { execFileSync } = await import("node:child_process");
  const compiled = join(outdir, ".tailwind.css");
  execFileSync(process.execPath, [join(root, "node_modules/@tailwindcss/cli/dist/index.mjs"), "-i", join(root, "src/browser/tailwind.css"), "-o", compiled, "--minify"], { cwd: root, stdio: ["ignore", "ignore", "inherit"] });
  const css = join(outdir, "workspace.css");
  await writeFile(css, (await readFile(css, "utf8")) + "\n" + (await readFile(compiled, "utf8")));
  await rm(compiled);
}

// Content-hashed names (src/browser-shell.ts): a page names the exact bundle this build made, so browsers may keep it
// for a year, and each one ships pre-compressed (brotli and gzip) beside it. The manifest is the only list the server
// serves these from.
{
  const digest = bytes => createHash("sha256").update(bytes).digest("hex");
  const compress = async bytes => Promise.all([
    brotliCompressAsync(bytes, { params: { [zlib.BROTLI_PARAM_MODE]: zlib.BROTLI_MODE_TEXT, [zlib.BROTLI_PARAM_QUALITY]: 11, [zlib.BROTLI_PARAM_SIZE_HINT]: bytes.length } }),
    gzipAsync(bytes, { level: 9 }),
  ]);
  const assetNames = ["workspace.js", "workspace.css", "terminal.js", "terminal.css"];
  const sortedChunks = Object.entries(chunks).sort(([a], [b]) => a.localeCompare(b));
  const [assetResults, chunkResults] = await Promise.all([
    Promise.all(assetNames.map(async name => {
      const bytes = await readFile(join(outdir, name));
      const sha256 = digest(bytes);
      // The full digest: the server serves a file under this name only when its bytes (decoded, for a compressed copy)
      // hash to it, so the name, not the manifest, says what the content is.
      const file = name.replace(/\.(js|css)$/, `.${sha256}.$1`);
      const [br, gz] = await compress(bytes);
      await Promise.all([
        writeFile(join(outdir, file), bytes),
        writeFile(join(outdir, `${file}.br`), br),
        writeFile(join(outdir, `${file}.gz`), gz),
        rm(join(outdir, name)),
      ]);
      return [name, { file, sha256, bytes: bytes.length, br: { sha256: digest(br), bytes: br.length }, gzip: { sha256: digest(gz), bytes: gz.length } }];
    })),
    Promise.all(sortedChunks.map(async ([file, chunk]) => {
      const [br, gz] = await compress(chunk.bytes);
      await Promise.all([
        writeFile(join(outdir, file), chunk.bytes),
        writeFile(join(outdir, `${file}.br`), br),
        writeFile(join(outdir, `${file}.gz`), gz),
      ]);
      return [file, { sha256: chunk.sha256, bytes: chunk.bytes.length, br: { sha256: digest(br), bytes: br.length }, gzip: { sha256: digest(gz), bytes: gz.length } }];
    })),
  ]);
  const assets = Object.fromEntries(assetResults);
  const chunkEntries = Object.fromEntries(chunkResults);
  await writeFile(join(outdir, "manifest.json"), `${JSON.stringify({ schemaVersion: 1, assets, chunks: chunkEntries, imports: workspaceImports, lazy, lazyStyles }, null, 2)}\n`);
}

// The reader doesn't need the editor. Check actual inputs, including transitive imports.
for (const bundle of [result, ssr]) {
  const editor = Object.keys(bundle.metafile.inputs).find(path => /node_modules\/(?:@tiptap|prosemirror-[^/]+|yjs|mermaid|katex)\//.test(path));
  if (editor) throw new Error(`browser build: unexpected editor dependency ${editor}`);
}

// Browser dependencies are bundled, so their package LICENSE files would
// otherwise be absent from the deployed dist. Include only packages actually
// present in the bundle, in a stable order without machine-specific paths.
const packageRoots = new Set();
for (const input of [...Object.keys(result.metafile.inputs), ...Object.keys(terminalBuild.metafile.inputs), ...Object.keys(ssr.metafile.inputs)]) {
  const match = input.match(/^(.*node_modules\/(?:@[^/]+\/)?[^/]+)\//);
  if (match) packageRoots.add(match[1]);
}
const notices = [await readFile(join(root, "THIRD_PARTY_NOTICES.md"), "utf8")];
// This release omits LICENSE from npm; its pinned upstream license is preserved
// in the root notices above. Keep the exception version-specific.
const recordedLicenses = new Set(["react-remove-scroll-bar@2.3.8"]);
for (const packageRoot of [...packageRoots].sort()) {
  const directory = resolve(root, packageRoot);
  const pkg = JSON.parse(await readFile(join(directory, "package.json"), "utf8"));
  // LICENSE, LICENSE.md and suffixed forms such as emoji-regex's LICENSE-MIT.txt.
  const files = (await readdir(directory)).filter(name => /^(licen[sc]e|notice)([.-][\w.-]*)?$/i.test(name)).sort();
  if (files.length === 0 && !recordedLicenses.has(`${pkg.name}@${pkg.version}`)) {
    throw new Error(`Missing redistribution license for bundled dependency ${pkg.name}`);
  }
  notices.push(`\n## Bundled dependency: ${pkg.name} ${pkg.version}\n`);
  for (const file of files) notices.push(await readFile(join(directory, file), "utf8"));
}
await writeFile(join(outdir, "THIRD_PARTY_NOTICES.txt"), notices.join("\n"));
