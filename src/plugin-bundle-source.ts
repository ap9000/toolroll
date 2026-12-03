/** Inert plug-in metadata and bounded, no-follow local reads. Nothing here executes a package. */
import { createHash } from "node:crypto";
import { type Stats, closeSync, constants, fstatSync, lstatSync, openSync, readSync, readdirSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { z } from "zod";
import { parseDocument } from "yaml";
import { homedir } from "node:os";
import { scanForSecrets } from "./evidence.js";
import { LIBRARY_LIMITS, type FetchedSkillBundle } from "./skill-library.js";
import { SKILL_LIMITS, validateSkill, type SkillPackage } from "./project-skills.js";
import type { Store } from "./store.js";

const words = z.string().min(1).max(200).refine(value => !/[\x00-\x1f\x7f]/.test(value));
const component = z.union([z.string().max(2000), z.array(z.string().max(2000)), z.record(z.string(), z.unknown())]);
const claudeManifest = z.strictObject({
  name: words.regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/), version: words.optional(), description: z.string().max(2000).optional(),
  author: z.union([words, z.strictObject({ name: words, email: words.optional(), url: words.optional() })]).optional(),
  homepage: words.optional(), repository: words.optional(), license: words.optional(), keywords: z.array(words).max(100).optional(),
  skills: z.union([z.string().max(2000), z.array(z.string().max(2000)).max(100)]).optional(), hooks: component.optional(), agents: component.optional(), commands: component.optional(),
  mcpServers: component.optional(), outputStyles: component.optional(), lspServers: component.optional(),
});
const toolrollManifest = z.strictObject({ manifestVersion: z.literal(1), execution: z.literal("data"), name: words, version: words.optional(), description: z.string().max(2000).optional() });
const metadataSchema = z.strictObject({ name: words.optional(), version: words.optional(), description: z.string().max(2000).optional(),
  ignoredParts: z.array(z.enum(["hooks", "agents", "commands", "mcp"])), contentHash: z.string().regex(/^[a-f0-9]{64}$/) });
export type PluginMetadata = z.infer<typeof metadataSchema>;
export const PLUGIN_MANIFEST_BYTES = 64 * 1024;
export function readPluginMetadata(json: string): PluginMetadata | null {
  if (json === "{}") return null; // Existing GitHub bundles predate plug-in awareness.
  const parsed = metadataSchema.safeParse(JSON.parse(json));
  if (!parsed.success) throw Error("Saved plug-in metadata could not be verified.");
  return parsed.data;
}
export function safeBundlePath(path: string): boolean {
  return path.length > 0 && !path.includes("\\") && !/[\x00-\x1f\x7f]/.test(path) && !isAbsolute(path) && !/^[a-zA-Z]:/.test(path)
    && path.split("/").every(part => part !== "" && part !== "." && part !== ".." && part.trim() === part);
}
export function ignoredPluginPath(path: string): boolean {
  return /^(?:hooks|agents|commands)(?:\/|$)/.test(path) || path === ".mcp.json";
}
/** Exact allowlist for the hidden metadata we read. Other dotfiles never enter a skill package. */
export function pluginManifestPath(path: string): boolean {
  return path === ".claude-plugin/plugin.json" || path === "toolroll-plugin.json";
}
function readPluginManifests(manifests: ReadonlyMap<string, Buffer>) {
  const read = <T>(path: string, schema: z.ZodType<T>): T | null => {
    const raw = manifests.get(path);
    if (raw === undefined) return null;
    if (raw.length > PLUGIN_MANIFEST_BYTES) throw Error(`${path} exceeds the 64 KB manifest limit.`);
    if (scanForSecrets(raw.toString("utf8")).length) throw Error(`${path} contains secret-like material.`);
    try {
      const json = new TextDecoder("utf-8", { fatal: true }).decode(raw);
      const value: unknown = JSON.parse(json);
      if (scanForSecrets(JSON.stringify(value)).length) throw Error("Decoded manifest contains secret-like material.");
      if (parseDocument(json, { uniqueKeys: true }).errors.length) throw Error("Duplicate manifest keys.");
      return schema.parse(value);
    }
    catch { throw Error(`${path} is not a valid plug-in manifest.`); }
  };
  return { claude: read(".claude-plugin/plugin.json", claudeManifest), own: read("toolroll-plugin.json", toolrollManifest) };
}
/** Explicit locations add to ordinary discovery; hidden segments are allowed only in the named prefix. */
export function pluginSkillLocations(manifests: ReadonlyMap<string, Buffer>): string[] {
  const { claude } = readPluginManifests(manifests);
  return [...new Set((typeof claude?.skills === "string" ? [claude.skills] : claude?.skills ?? []).map(value => {
    const path = value.startsWith("./") ? value.slice(2) : value;
    if (!safeBundlePath(path) || /^[a-zA-Z]:/.test(path)) throw Error("Unsafe plug-in skills path; use a relative path without traversal.");
    return path;
  }))];
}
export function pluginSkillPathAllowed(path: string, locations: readonly string[]): boolean {
  if (path.split("/").some(part => part.startsWith(".")) && !locations.some(location => path === location || path.startsWith(`${location}/`) || location.startsWith(`${path}/`))) return false;
  return path.split("/").every((part, index, parts) => !part.startsWith(".") || locations.some(location => {
    const prefix = parts.slice(0, index + 1).join("/");
    return location === prefix || location.startsWith(`${prefix}/`);
  }));
}
export function resolvePluginSkillRoots(paths: readonly string[], manifests: ReadonlyMap<string, Buffer>): string[] {
  const locations = pluginSkillLocations(manifests), all = new Set(paths);
  const ordinary = paths.filter(path => !ignoredPluginPath(path) && !path.split("/").some(part => part.startsWith("."))
    && (path === "SKILL.md" || path.endsWith("/SKILL.md")))
    .map(path => path === "SKILL.md" ? "" : path.slice(0, -9));
  const roots = [...ordinary];
  for (const location of locations) {
    const listed = all.has(`${location}/SKILL.md`) ? [location] : paths.filter(path => path.startsWith(`${location}/`) && path.endsWith("/SKILL.md"))
      .map(path => path.slice(0, -9)).filter(root => !root.slice(location.length + 1).includes("/"));
    const allowed = listed.filter(root => !ignoredPluginPath(root) && pluginSkillPathAllowed(`${root}/SKILL.md`, locations));
    if (!allowed.length) throw Error(`No skills found at listed path "${location}".`);
    roots.push(...allowed);
  }
  return [...new Set(roots)].sort((a, b) => a.length - b.length || a.localeCompare(b));
}
export function bundleMetadata(paths: readonly string[], manifests: ReadonlyMap<string, Buffer>, skills: readonly SkillPackage[]): PluginMetadata {
  const { claude, own } = readPluginManifests(manifests);
  const ignoredParts: PluginMetadata["ignoredParts"] = [];
  if (paths.some(path => /^hooks(?:\/|$)/.test(path)) || claude?.hooks !== undefined) ignoredParts.push("hooks");
  if (paths.some(path => /^agents(?:\/|$)/.test(path)) || claude?.agents !== undefined) ignoredParts.push("agents");
  if (paths.some(path => /^commands(?:\/|$)/.test(path)) || claude?.commands !== undefined) ignoredParts.push("commands");
  if (paths.includes(".mcp.json") || claude?.mcpServers !== undefined) ignoredParts.push("mcp");
  const info = own ?? claude;
  const contentHash = createHash("sha256").update(JSON.stringify([
    [...manifests].sort(([a], [b]) => a.localeCompare(b)).map(([path, raw]) => [path, raw.toString("base64")]),
    ignoredParts, [...skills].sort((a, b) => a.name.localeCompare(b.name)).map(skill => [skill.name, skill.files]),
  ])).digest("hex");
  return { ...(info?.name === undefined ? {} : { name: info.name }), ...(info?.version === undefined ? {} : { version: info.version }),
    ...(info?.description === undefined ? {} : { description: info.description }), ignoredParts, contentHash };
}
export function ignoredPluginLine(parts: readonly string[]): string | null {
  const labels = parts.map(part => ({ hooks: "Hooks", agents: "Subagents", commands: "Commands", mcp: "Tool servers" })[part]);
  return labels.length ? `${labels.join(", ")} in this plug-in don't run in Toolroll.` : null;
}
const fold = (path: string) => process.platform === "darwin" || process.platform === "win32" ? path.toLowerCase() : path;
const contains = (root: string, path: string) => fold(path) === fold(root) || fold(path).startsWith(fold(root.endsWith(sep) ? root : root + sep));
/** Recorded state/worktree roots and fixed legacy secret locations, never paths supplied by a package or git config. */
export function localPluginRoot(store: Store, folder: string): string {
  if (!folder.trim() || folder.includes("\0") || folder.split(/[\\/]/).includes("..")) throw Error("Use a folder path without traversal segments.");
  const absolute = resolve(folder.startsWith("~/") ? join(homedir(), folder.slice(2)) : folder), root = realpathSync.native(absolute);
  // The chosen folder itself can't be a symlink (a link to an otherwise allowed folder). System parents such as
  // macOS /tmp -> /private/tmp are ordinary; every comparison below uses the resolved path.
  if (lstatSync(absolute).isSymbolicLink()) throw Error("Plug-in folders cannot contain symlinks.");
  if (dirname(root) === root) throw Error("Choose a plug-in folder other than the filesystem root.");
  const db = store.databaseFile();
  const blocked = [...(db === null ? [] : [dirname(db), dirname(realpathSync.native(db))]), ...store.listWorktrees().map(tree => tree.path), ...store.handle.prepare("SELECT DISTINCT worktree FROM run WHERE worktree IS NOT NULL").all().map(row => String(row["worktree"]))];
  blocked.push(join(homedir(), ".toolroll", "tool-secrets"), join(homedir(), ".standing-orders", "tool-secrets"),
    ...store.handle.prepare("SELECT DISTINCT clone_path FROM direct_chat_thread WHERE clone_path IS NOT NULL").all().map(row => String(row["clone_path"])));
  for (const path of blocked) {
    // A missing recorded worktree cannot be this existing source. Other read failures fail closed.
    let real: string;
    try { real = realpathSync.native(path); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") continue; throw error; }
    if (contains(real, root) || contains(root, real)) throw Error("Choose a folder outside Toolroll state and build worktrees.");
  }
  if (!lstatSync(root).isDirectory()) throw Error("Choose a plug-in folder.");
  return root;
}
export function fetchLocalSkillBundle(store: Store, folder: string): FetchedSkillBundle {
  const root = localPluginRoot(store, folder);
  const files = new Map<string, Buffer>(), paths: string[] = [], pending: { full: string; path: string; stat: Stats }[] = [];
  let bytes = 0, count = 0, entries = 0;
  const ancestors = new Map<string, Stats>();
  const verifyAncestors = (full: string): void => {
    for (let dir = dirname(full); contains(root, dir); dir = dirname(dir)) {
      const expected = ancestors.get(dir), actual = lstatSync(dir);
      if (!expected || actual.isSymbolicLink() || !actual.isDirectory() || actual.dev !== expected.dev || actual.ino !== expected.ino || realpathSync.native(dir) !== dir)
        throw Error("Plug-in folder changed while reading.");
      if (dir === root) break;
    }
  };
  let locations: string[] = [];
  const walk = (dir: string, relative: string, depth: number, inert = false): void => {
    if (depth > 32) throw Error("Plug-in folder nesting exceeds the limit.");
    const fd = openSync(dir, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_DIRECTORY | constants.O_NONBLOCK);
    try {
      const before = fstatSync(fd);
      if (!before.isDirectory() || realpathSync.native(dir) !== dir || !contains(root, dir)) throw Error("Plug-in folder changed while reading.");
      const expected = ancestors.get(dir);
      if (expected && (expected.dev !== before.dev || expected.ino !== before.ino)) throw Error("Plug-in folder changed while reading.");
      ancestors.set(dir, before);
      for (const name of readdirSync(dir).sort()) {
        const path = relative ? `${relative}/${name}` : name;
        if (!safeBundlePath(path)) throw Error("Unsafe plug-in file path.");
        const full = join(dir, name), stat = lstatSync(full);
        if (stat.isSymbolicLink()) throw Error("Plug-in folders cannot contain symlinks.");
        if (stat.isFile() && stat.nlink !== 1) throw Error("Plug-in files cannot be hard links.");
        if (++entries > LIBRARY_LIMITS.maxBundleFiles * 2 || !stat.isDirectory() && ++count > LIBRARY_LIMITS.maxBundleFiles) throw Error("Plug-in exceeds the file limit.");
        paths.push(path);
        // Unsupported components are noted, never read or copied. Hidden files follow the GitHub exclusion rule.
        if (inert || ignoredPluginPath(path)) { if (stat.isDirectory()) walk(full, path, depth + 1, true); continue; }
        if (!pluginSkillPathAllowed(path, locations) && path !== ".claude-plugin" && !pluginManifestPath(path)) continue;
        if (stat.isDirectory()) { walk(full, path, depth + 1); continue; }
        if (!stat.isFile()) throw Error("Plug-in contains a non-regular file.");
        // Read later, and only when the file belongs to a skill (or is a manifest): the rest of a repo
        // (screenshots, sources, data) is outside the package, as on the GitHub path.
        pending.push({ full, path, stat });
      }
      const after = lstatSync(dir);
      if (after.isSymbolicLink() || before.ino !== after.ino || before.dev !== after.dev) throw Error("Plug-in folder changed while reading.");
    } finally { closeSync(fd); }
  };
  const readOne = (full: string, path: string, stat: Stats): void => {
    verifyAncestors(full);
    if (stat.nlink !== 1) throw Error("Plug-in files cannot be hard links.");
    const cap = pluginManifestPath(path) ? PLUGIN_MANIFEST_BYTES : SKILL_LIMITS.fileBytes;
    if (stat.size > cap || bytes + stat.size > LIBRARY_LIMITS.maxBundleBytes) throw Error("Plug-in exceeds the file or size limit.");
    const file = openSync(full, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const opened = fstatSync(file);
      if (!opened.isFile() || opened.nlink !== 1 || opened.dev !== stat.dev || opened.ino !== stat.ino || realpathSync.native(full) !== full) throw Error("Plug-in file changed while reading.");
      verifyAncestors(full);
      // Bounded read even when the file grows after fstat.
      const raw = Buffer.alloc(cap + 1);
      let size = 0;
      while (size < raw.length) { const n = readFileChunk(file, raw, size); if (n === 0) break; size += n; }
      if (size > cap || bytes + size > LIBRARY_LIMITS.maxBundleBytes) throw Error("Plug-in exceeds the file or size limit.");
      bytes += size;
      if (scanForSecrets(raw.subarray(0, size).toString("utf8")).length) throw Error("Plug-in contains secret-like material.");
      files.set(path, raw.subarray(0, size));
      verifyAncestors(full);
      const after = lstatSync(full);
      if (after.isSymbolicLink() || after.nlink !== 1 || after.ino !== opened.ino || after.dev !== opened.dev || realpathSync.native(full) !== full) throw Error("Plug-in file changed while reading.");
    } finally { closeSync(file); }
  };
  walk(root, "", 0);
  for (const one of pending.filter(one => pluginManifestPath(one.path))) readOne(one.full, one.path, one.stat);
  const manifests = new Map([...files].filter(([path]) => pluginManifestPath(path)));
  locations = pluginSkillLocations(manifests);
  // Inventory explicit hidden locations too, without reading unrelated repository files.
  if (locations.some(path => path.split("/").some(part => part.startsWith(".")))) {
    pending.length = 0; paths.length = 0; entries = 0; count = 0;
    walk(root, "", 0);
  }
  const roots = resolvePluginSkillRoots(pending.map(one => one.path), manifests);
  for (const one of pending) {
    if (!pluginManifestPath(one.path) && pluginSkillPathAllowed(one.path, locations) && roots.some(dir => dir === "" || one.path.startsWith(`${dir}/`))) readOne(one.full, one.path, one.stat);
  }
  localPluginRoot(store, root);
  if (!roots.length) throw Error(paths.includes(".claude-plugin/marketplace.json") ? "This is a plug-in list; paste the link to one plug-in in it." : "No SKILL.md files were found in that folder.");
  if (roots.length > LIBRARY_LIMITS.maxSkills) throw Error("Plug-in exceeds the skill limit.");
  const skills: SkillPackage[] = [];
  for (const skillRoot of roots) {
    const owned = [...files].filter(([path]) => !pluginManifestPath(path) && (skillRoot === "" || path.startsWith(`${skillRoot}/`))
      && !roots.some(other => other !== skillRoot && other.length > skillRoot.length && path.startsWith(`${other}/`)))
      .map(([path, raw]) => ({ path: skillRoot ? path.slice(skillRoot.length + 1) : path, base64: raw.toString("base64") }));
    const pkg = validateSkill(owned, `local:${basename(root)}${skillRoot ? `/${skillRoot}` : ""}`);
    if (skills.some(skill => skill.name === pkg.name)) throw Error(`Duplicate skill name "${pkg.name}".`);
    skills.push(pkg);
  }
  const metadata = bundleMetadata(paths, manifests, skills);
  return { id: `local:${createHash("sha256").update(root).digest("hex")}`, repoUrl: root, owner: "local", repoName: basename(root), branch: "", subpath: "",
    commit: metadata.contentHash, sourceKind: "local", metadata, skills, skipped: [] };
}

function readFileChunk(fd: number, raw: Buffer, offset: number): number { return readSync(fd, raw, offset, raw.length - offset, null); }
