/** The Mac writes these settings after the person approves a dev server or static pages.
 * Authority comes from the protected Toolroll folder. The digest binds a job to one version of those settings.
 * Repository files cannot select the target. See CanvasServerCapture.swift and CanvasStaticCapture.swift. */
import { createHash } from "node:crypto";
import { fstatSync, realpathSync, statSync } from "node:fs";
import { join, sep } from "node:path";
import { withDirScope } from "./canvas-fs.js";
import { webSlug } from "./canvas-reads.js";

const CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const FLAGS = ["--headless=new", "--disable-gpu", "--hide-scrollbars"];
const sha = (value: string | Buffer): string => createHash("sha256").update(value).digest("hex");
const exact = (value: unknown, keys: string): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value)
  && Object.keys(value).length === keys.split(",").length && keys.split(",").every(key => Object.hasOwn(value, key));

export interface StaticCapture {
  digest: string;
  executable: string;
  args: readonly string[];
  pages: { path: string; html: string }[];
}

export interface ServerCapture {
  digest: string;
  folder: string;
  port: number;
  argv: string[];
  pages: { path: string }[];
}

// Match CanvasServerCapture.swift. A package script is a suggestion, never passed to npm or
// a shell. Launch the reviewed words with Toolroll's Node, without hooks or project npm config.
function serverTarget(repo: string, config: unknown, digest: string, consolePort: number | null): ServerCapture | null {
  if (!exact(config, "argv,command,folder,port,project,routes,schema,script,surface,viewports")
    || config.project !== repo || config.surface !== "web" || JSON.stringify(config.viewports) !== '["1440x900","390x844"]'
    || typeof config.port !== "number" || !Number.isInteger(config.port) || config.port < 1024 || config.port > 65535
    || !consolePort || config.port === consolePort || typeof config.folder !== "string" || typeof config.command !== "string"
    || typeof config.script !== "string" || !Array.isArray(config.routes) || !config.routes.length || config.routes.length > 10) return null;
  const { folder, command, port, script, routes } = config;
  if (folder !== repo && !folder.startsWith(repo + sep)) return null;
  const parts = folder === repo ? [] : folder.slice(repo.length + 1).split("/");
  if (parts.length > 8 || parts.some(p => !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,120}$/.test(p) || p.includes(".."))) return null;
  const pages: ServerCapture["pages"] = [];
  const slugs = new Set<string>();
  for (const path of routes) {
    if (typeof path !== "string" || path.length > 100 || !/^\/(?:[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*)?$/.test(path)
      || slugs.has(webSlug(path))) return null;
    pages.push({ path });
    slugs.add(webSlug(path));
  }
  return withDirScope(files => {
    let current = files.root(repo);
    for (const part of parts) current = current && files.child(current, part);
    if (!current || current.path !== folder) return null;
    const name = /^npm run (dev|start|preview)$/.exec(command)?.[1];
    if (name) {
      const pkg = files.readFile(current, "package.json", 2 * 1024 * 1024);
      if (!pkg || !script || JSON.parse(pkg.bytes.toString("utf8"))?.scripts?.[name] !== script) return null;
    } else if (script !== "" || !command.startsWith("node ")) return null;
    const words = script || command;
    if (words.length > 500 || !/^[A-Za-z0-9_-]+(?: [A-Za-z0-9_./:=@,-]+)*$/.test(words)) return null;
    const [tool, ...argv] = words.split(" ");
    if (tool === "node") {
      if (!argv[0] || !/^[A-Za-z0-9_][A-Za-z0-9_./-]*\.[cm]?js$/.test(argv[0]) || argv[0].includes("..")) return null;
    } else if (tool && /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(tool)) argv.unshift("node_modules/.bin/" + tool);
    else return null;
    const entry = realpathSync(join(folder, argv[0]!));
    if (!entry.startsWith(repo + sep) || !statSync(entry).isFile()) return null;
    argv[0] = entry;
    if (words === "vite") argv.push("--host", "127.0.0.1", "--port", String(port), "--strictPort");
    if (JSON.stringify(config.argv) !== JSON.stringify(argv)) return null;
    return files.holds(current) ? { digest, folder, port, argv, pages } : null;
  });
}

export function captureTarget(home: string, repo: string, consolePort: number | null): StaticCapture | ServerCapture | null {
  try {
    return withDirScope(scope => {
      const dir = join(home, ".config/toolroll/canvas");
      if (dir.startsWith(repo + sep) || repo.startsWith(dir + sep) || dir === repo) return null;
      const settings = scope.root(dir);
      const root = scope.root(repo);
      if (!settings || !root) return null;
      const owner = process.getuid?.();
      const trusted = (st: { uid: number; mode: number }) => st.uid === owner && (st.mode & 0o022) === 0;
      if (!trusted(fstatSync(settings.fd))) return null;
      const entry = scope.readFile(settings, sha(repo) + ".json", 32 * 1024);
      if (!entry || !trusted(entry.stats)) return null;
      const box: unknown = JSON.parse(entry.bytes.toString("utf8"));
      if (!exact(box, "digest,terms") || typeof box.terms !== "string" || box.digest !== sha(box.terms)) return null;
      const config: unknown = JSON.parse(box.terms);
      if (typeof config === "object" && config && "schema" in config && config.schema === "toolroll.canvas-server/v1") {
        const target = serverTarget(repo, config, box.digest, consolePort);
        return scope.holds(root) && scope.holds(settings) ? target : null;
      }
      if (!exact(config, "arguments,executable,project,routes,schema,surface,viewports")
        || config.schema !== "toolroll.canvas-static/v1" || config.project !== repo || config.surface !== "web"
        || config.executable !== CHROME || JSON.stringify(config.arguments) !== JSON.stringify(FLAGS)
        || JSON.stringify(config.viewports) !== '["1440x900","390x844"]'
        || !Array.isArray(config.routes) || !config.routes.length || config.routes.length > 10) return null;
      const pages: StaticCapture["pages"] = [];
      const seen = new Set<string>();
      for (const route of config.routes) {
        if (!exact(route, "file,path,sha256") || typeof route.path !== "string" || typeof route.file !== "string"
          || route.path.length > 100 || route.file.length > 500 || seen.has(webSlug(route.path))) return null;
        seen.add(webSlug(route.path));
        const parts = route.file.split("/");
        const name = parts.pop()!;
        const stem = /^([A-Za-z0-9][A-Za-z0-9_-]*)\.html$/.exec(name)?.[1];
        if (!stem || route.path !== (stem === "index" ? "/" : "/" + stem)
          || parts.length > 8 || parts.some(part => part.startsWith("."))) return null;
        const file = withDirScope(files => {
          let parent = files.root(repo);
          for (const part of parts) parent = parent && files.child(parent, part);
          return parent && files.readFile(parent, name, 2 * 1024 * 1024);
        });
        if (!file || route.sha256 !== sha(file.bytes)) return null;
        const html = new TextDecoder("utf-8", { fatal: true }).decode(file.bytes);
        // Refuse active documents outright. The renderer independently denies navigation, scripts and remote resources.
        if (!html.trim() || /\0|<(?:script|link|base|i?frame|object|embed|portal)\b|http-equiv/i.test(html)) return null;
        pages.push({ path: route.path, html });
      }
      if (!scope.holds(root) || !scope.holds(settings)) return null;
      return { digest: box.digest, executable: CHROME, args: FLAGS, pages };
    });
  } catch { return null; }
}

export function installedCaptureBrowser(executable: string = CHROME): string | null {
  try { return executable === CHROME && realpathSync(executable) === executable ? executable : null; }
  catch { return null; }
}
