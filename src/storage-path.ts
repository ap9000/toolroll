import { lstatSync, readlinkSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

/**
 * Map Apple’s documented privacy categories to their standard macOS locations.
 * https://developer.apple.com/documentation/xcode/protecting-local-app-data-using-containers (other apps and groups)
 * https://developer.apple.com/videos/play/wwdc2019/701/ (private app data, personal folders, cloud and mounted volumes)
 * https://support.apple.com/guide/security/secddd1d86a6/web (Files and Folders)
 * https://support.apple.com/guide/mac-help/mh35847/mac (Contacts, Photos, Calendars, Reminders).
 * Treat every container as another app's, all of Safari's stores as private, and every volume under /Volumes as
 * potentially removable or remote. Photos libraries can be moved and renamed. Match components, including on
 * case-insensitive Macs, before any probe of a descendant.
 */
const PRIVATE_LIBRARY = new Set([
  "containers", "group containers", "mail", "messages", "safari", "cookies", "httpstorages", "webkit",
  "calendars", "contacts", "addressbook", "application support/addressbook", "reminders", "mobile documents", "cloudstorage",
]);
const PRIVATE_FOLDERS = new Set(["desktop", "documents", "downloads"]);

export function macPrivateBoundary(path: string, home: string): boolean {
  const lower = path.toLowerCase().replace(/^\/system\/volumes\/data(?=\/)/, "");
  if (lower === "/volumes" || lower === "/network" || lower === "/net" || lower.endsWith(".photoslibrary")) return true;
  const marker = lower.lastIndexOf("/library/");
  if (marker >= 0 && PRIVATE_LIBRARY.has(lower.slice(marker + "/library/".length))) return true;
  const parent = dirname(lower);
  return (parent === home.toLowerCase() || /^\/users\/[^/]+$/.test(parent)) && PRIVATE_FOLDERS.has(lower.slice(parent.length + 1));
}

type StoragePath = { path: string; private: boolean; error?: NodeJS.ErrnoException };

/** Resolve redirects one component at a time. realpath on the whole name would probe private descendants before
 * we could check its result. readlink at the boundary itself can identify a relocated folder without entering it.
 * Keep the unexamined suffix in the deny, even for absent roots. */
export function storagePath(input: string, home: string, platform: NodeJS.Platform, deep = false): StoragePath {
  if (platform !== "darwin") {
    try { return { path: realpathSync(input), private: false }; } catch { return { path: resolve(input), private: false }; }
  }
  let path = "/";
  const remaining = (input.startsWith("/") ? input : resolve(input)).split("/").filter(Boolean);
  let redirects = 0;
  while (remaining.length > 0) {
    const component = remaining.shift()!;
    if (component === ".") continue;
    if (component === "..") { path = dirname(path); continue; }
    const next = join(path, component);
    const boundary = !deep && macPrivateBoundary(next, home);
    try {
      if (!boundary && !lstatSync(next).isSymbolicLink()) { path = next; continue; }
      const target = readlinkSync(next);
      if (++redirects > 40) throw Object.assign(new Error("Too many storage redirects"), { code: "ELOOP" });
      if (target.startsWith("/")) path = "/";
      remaining.unshift(...target.split("/").filter(part => part !== "" && part !== "."));
    } catch (error) {
      if (boundary) return { path: join(next, ...remaining), private: true };
      return { path: join(next, ...remaining), private: false, error: error as NodeJS.ErrnoException };
    }
  }
  return { path, private: false };
}
