#!/usr/bin/env node
/** Build a self-contained browser client. No CDN, provider token, or runtime loader. */
import { build } from "esbuild";
import { createHash } from "node:crypto";
import { mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { brotliCompressSync, constants as zlib, gzipSync } from "node:zlib";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const outdir = join(root, "dist", "browser");
// --development: React's development build, unminified, for the hydration check (scripts/hydration-check.mjs), which
// reads React's own warnings for markup the server and the browser drew differently. Never shipped.
const development = process.argv.includes("--development");
const mode = { minify: !development, define: { "process.env.NODE_ENV": development ? '"development"' : '"production"' } };

// Remove stale bundles produced by an earlier entry point or compiler config.
await rm(outdir, { recursive: true, force: true });
await mkdir(outdir, { recursive: true });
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
  // Typefaces are the console's own pre-auth assets (pages-assets.ts), never bundled.
  external: ["/fonts/*"],
  define: mode.define,
  banner: { js: "/*! Third-party notices: /assets/THIRD_PARTY_NOTICES.txt */" },
  logLevel: "info",
};
// The workspace splits (src/browser/lazy-views.tsx): the rebuilt views (one chunk), the Flows canvas, a result, the Live grid and
// team chat are chunks of their own, imported by the page's own module script. Live mode's terminal stays one
// file of its own.
const result = await build({ ...browserOptions, entryPoints: { workspace: "src/browser/app.tsx" }, splitting: true, chunkNames: "chunk-[name]-[hash]", write: false });
const terminalBuild = await build({ ...browserOptions, entryPoints: { terminal: "src/browser/terminal-app.tsx" } });

// Each chunk is named by the full SHA-256 of its exact bytes (`chunk-<view>.<digest>.js`), as the bundles are below:
// the server serves a file only under the name its bytes prove. A file's bytes name the chunks it imports, so a chunk is
// named after every chunk it imports has its final name (the import graph has no cycles: esbuild's chunks never import
// an entry point). The workspace entry keeps its plain name here and is hashed with the other bundles below.
const LAZY_VIEWS = { "src/browser/views/bundle.ts": "views", "src/browser/views/flow-view.tsx": "flow", "src/browser/views/result-view.tsx": "result", "src/browser/views/agents-live-view.tsx": "agents-live", "src/browser/team-chat.tsx": "team-chat" };
const chunks = {};
const lazy = {};
let workspaceImports = [];
{
  const digest = bytes => createHash("sha256").update(bytes).digest("hex");
  const base = path => path.slice(path.lastIndexOf("/") + 1);
  const files = new Map(result.outputFiles.map(file => [base(file.path), file]));
  const meta = new Map(Object.entries(result.metafile.outputs).map(([path, info]) => [base(path), info]));
  const outputsOf = name => (meta.get(name)?.imports ?? []).filter(one => !one.external).map(one => base(one.path)).filter(one => one.startsWith("chunk-"));
  const staticOf = name => (meta.get(name)?.imports ?? []).filter(one => !one.external && one.kind === "import-statement").map(one => base(one.path)).filter(one => one.startsWith("chunk-"));
  const finalName = new Map();
  const naming = new Set();
  const rewrite = name => {
    let text = Buffer.from(files.get(name).contents).toString("utf8");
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
  for (const name of files.keys()) {
    if (name.startsWith("chunk-") && name.endsWith(".css")) throw new Error(`browser build: a split chunk has its own stylesheet (${name}); import its CSS from a module the workspace loads at once`);
    if (name.startsWith("chunk-") && name.endsWith(".js")) nameOf(name);
  }
  // The workspace entry, its chunk names final.
  await writeFile(join(outdir, "workspace.js"), rewrite("workspace.js"));
  await writeFile(join(outdir, "workspace.css"), Buffer.from(files.get("workspace.css").contents));
  // What a page fetches beside the bundle: the chunks the entry imports at once, and each lazy view's chunk with the
  // chunks it imports at once.
  const closure = (start, seen = new Set()) => { for (const one of staticOf(start)) if (!seen.has(one)) { seen.add(one); closure(one, seen); } return seen; };
  workspaceImports = [...closure("workspace.js")].map(one => finalName.get(one)).sort();
  for (const [name, info] of meta) {
    const view = info.entryPoint === undefined ? undefined : LAZY_VIEWS[info.entryPoint];
    if (view === undefined || !name.startsWith("chunk-")) continue;
    lazy[view] = [name, ...closure(name)].map(one => finalName.get(one)).filter(one => !workspaceImports.includes(one)).sort();
  }
  for (const view of Object.values(LAZY_VIEWS)) if (lazy[view] === undefined) throw new Error(`browser build: the ${view} view is not a chunk of its own`);
}

// The terminal UI (src/tui) is one self-contained Node bundle: Ink, React and yoga-layout (its wasm ships inlined as
// base64 in yoga-layout's own ESM build) go in, so the package gains no runtime dependency. The CLI loads it only
// through a dynamic import on the paths that show it.
const tui = await build({
  absWorkingDir: root,
  entryPoints: ["src/tui/entry.tsx"],
  outfile: join(root, "dist", "tui.js"),
  bundle: true,
  preserveSymlinks: true,
  format: "esm",
  platform: "node",
  target: ["node22"],
  jsx: "automatic",
  tsconfig: "tsconfig.tui.json",
  minify: mode.minify,
  sourcemap: false,
  charset: "utf8",
  legalComments: "eof",
  metafile: true,
  define: mode.define,
  // Bundled CommonJS (signal-exit, stack-utils) requires Node built-ins, which an ESM bundle has no `require` for.
  banner: { js: 'import { createRequire as __tuiCreateRequire } from "node:module"; const require = __tuiCreateRequire(import.meta.url); /*! Third-party notices: browser/THIRD_PARTY_NOTICES.txt */' },
  plugins: [{
    // Ink imports React DevTools only when DEV=true; the bundle ships without it, so that import is an empty module
    // (on Windows esbuild's resolveDir uses backslashes, so the match takes either separator).
    name: "ink-no-devtools",
    setup(builder) {
      builder.onResolve({ filter: /^\.\/devtools\.js$/ }, args => /node_modules[\\/]ink[\\/]build$/.test(args.resolveDir) ? { path: "ink-devtools", namespace: "ink-no-devtools" } : undefined);
      builder.onLoad({ filter: /.*/, namespace: "ink-no-devtools" }, () => ({ contents: "export {};", loader: "js" }));
    },
  }],
  logLevel: "info",
});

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
  loader: { ".css": "empty" },
  external: ["/fonts/*"],
  define: mode.define,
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
  const assets = {};
  for (const name of ["workspace.js", "workspace.css", "terminal.js", "terminal.css"]) {
    const bytes = await readFile(join(outdir, name));
    const sha256 = digest(bytes);
    // The full digest: the server serves a file under this name only when its bytes (decoded, for a compressed copy)
    // hash to it, so the name, not the manifest, says what the content is.
    const file = name.replace(/\.(js|css)$/, `.${sha256}.$1`);
    const br = brotliCompressSync(bytes, { params: { [zlib.BROTLI_PARAM_MODE]: zlib.BROTLI_MODE_TEXT, [zlib.BROTLI_PARAM_QUALITY]: 11, [zlib.BROTLI_PARAM_SIZE_HINT]: bytes.length } });
    const gzip = gzipSync(bytes, { level: 9 });
    await writeFile(join(outdir, file), bytes);
    await writeFile(join(outdir, `${file}.br`), br);
    await writeFile(join(outdir, `${file}.gz`), gzip);
    await rm(join(outdir, name));
    assets[name] = { file, sha256, bytes: bytes.length, br: { sha256: digest(br), bytes: br.length }, gzip: { sha256: digest(gzip), bytes: gzip.length } };
  }
  // The chunks, each pre-compressed the same way; `imports`: what the workspace bundle imports at once (a page preloads
  // these with it); `lazy`: each split view's chunks (a page that shows it preloads them too).
  const chunkEntries = {};
  for (const [file, chunk] of Object.entries(chunks).sort(([a], [b]) => a.localeCompare(b))) {
    const br = brotliCompressSync(chunk.bytes, { params: { [zlib.BROTLI_PARAM_MODE]: zlib.BROTLI_MODE_TEXT, [zlib.BROTLI_PARAM_QUALITY]: 11, [zlib.BROTLI_PARAM_SIZE_HINT]: chunk.bytes.length } });
    const gzip = gzipSync(chunk.bytes, { level: 9 });
    await writeFile(join(outdir, file), chunk.bytes);
    await writeFile(join(outdir, `${file}.br`), br);
    await writeFile(join(outdir, `${file}.gz`), gzip);
    chunkEntries[file] = { sha256: chunk.sha256, bytes: chunk.bytes.length, br: { sha256: digest(br), bytes: br.length }, gzip: { sha256: digest(gzip), bytes: gzip.length } };
  }
  await writeFile(join(outdir, "manifest.json"), `${JSON.stringify({ schemaVersion: 1, assets, chunks: chunkEntries, imports: workspaceImports, lazy }, null, 2)}\n`);
}

// Browser dependencies are bundled, so their package LICENSE files would
// otherwise be absent from the deployed dist. Include only packages actually
// present in the bundle, in a stable order without machine-specific paths.
const packageRoots = new Set();
for (const input of [...Object.keys(result.metafile.inputs), ...Object.keys(terminalBuild.metafile.inputs), ...Object.keys(tui.metafile.inputs), ...Object.keys(ssr.metafile.inputs)]) {
  const match = input.match(/^(.*node_modules\/(?:@[^/]+\/)?[^/]+)\//);
  if (match) packageRoots.add(match[1]);
}
const notices = [await readFile(join(root, "THIRD_PARTY_NOTICES.md"), "utf8")];
// This release omits LICENSE from npm; its pinned upstream license is preserved
// in the root notices above. Keep the exception version-specific.
const recordedLicenses = new Set(["react-remove-scroll-bar@2.3.8", "yoga-layout@3.2.1"]);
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
