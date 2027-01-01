import { createHash, randomBytes } from "node:crypto";
import { closeSync, constants, fstatSync, linkSync, openSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { MAX_PAGE_BYTES, type PageHistory, type PageHistoryRequest, type PageVersion } from "./contracts/canvas-page.js";
import { pageFileStands, pageHeader, parsePage, type PageRecord } from "./pages.js";

function edge(root: string, slug: string, digest: string) {
  const key = createHash("sha256").update(JSON.stringify([slug, digest])).digest("hex");
  return join(root, ".previous-" + key);
}

// A write publishes its predecessor before the atomic Page rename. The only
// starting point readers accept is the current Page, so a failed rename never
// advances history. No directory scans or Git commands in personal storage.
function previous(root: string, slug: string, digest: string) {
  let fd: number;
  try { fd = openSync(edge(root, slug, digest), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.size > MAX_PAGE_BYTES + 65) throw Error("Invalid revision");
    const value = readFileSync(fd, "utf8");
    const parsed = parsePage(slug, value.slice(65));
    if (!parsed.ok || parsed.page.digest !== value.slice(0,64) || value[64] !== "\n" ||
        parsed.page.frontmatter.genre === "app") throw Error("Invalid revision");
    return parsed.page;
  } finally { closeSync(fd); }
}

export function savePersonalVersion(root: string) {
  return (before: PageRecord, after: PageRecord) => {
    if (before.digest !== after.digest) {
      const path = edge(root, before.slug, after.digest);
      const existing = previous(root, before.slug, after.digest);
      if (existing && existing.digest !== before.digest) throw Error("Conflicting revision");
      if (!existing) {
        const temp = path + "." + randomBytes(12).toString("hex");
        writeFileSync(temp, before.digest + "\n" + pageHeader(before) + before.body, {flag:"wx", mode:0o600});
        try { linkSync(temp, path); } finally { unlinkSync(temp); }
      }
    }
  };
}

// Match Canvas history's response contract. References grant no access: validate
// the account, current digest and Page on every request. Cache no document text.
export function personalHistoryReader() {
  const refs = new Map<string, {scope:string; child:string; count:number; seen?: Set<string>}>();
  function issue(kind: "n" | "v", scope: string, child: string, count: number, seen?: Set<string>) {
    const key = kind + randomBytes(24).toString("hex");
    if (refs.size >= 4096) refs.delete(refs.keys().next().value!);
    refs.set(key, {scope, child, count, ...(seen ? {seen} : {})});
    return key;
  }
  return (root: string, slug: string, request: PageHistoryRequest, reader: string): PageHistory => {
    const {digest, history} = request;
    if (!pageFileStands(root, slug, digest)) return {state:"moved"};
    if (history === "capabilities") return {state:"supported"};
    const scope = JSON.stringify([root,slug,digest,reader]);
    const saved = refs.get(history);
    if (history !== "list" && saved?.scope !== scope) return {state:"expired"};
    if (saved?.seen) refs.delete(history);
    const seen = saved?.seen ?? new Set([digest]);
    let child = saved?.child ?? digest, count = saved?.count ?? 0;
    const entries: PageVersion[] = [];
    try {
      while (entries.length < 20 && count < 1000) {
        const page = previous(root, slug, child);
        if (!page) return history.startsWith("v") ? {state:"unreadable"} : {state:"list", entries, limited:false};
        const f = page.frontmatter;
        if (seen.has(page.digest) || !Number.isFinite(Date.parse(f.updated_at))) return {state:"unreadable"};
        seen.add(page.digest);
        if (history.startsWith("v")) return {state:"version", ref:history, title:f.title, body:page.body};
        entries.push({ref:issue("v",scope,child,count),commit:page.digest,committedAt:f.updated_at,author:f.updated_by ?? "",deleted:false});
        child = page.digest;
        count++;
      }
      const more = !!previous(root, slug, child);
      return {state:"list", entries, limited:more && count === 1000, ...(more && count < 1000 ? {next:issue("n",scope,child,count,seen)} : {})};
    } catch { return {state:"unreadable"}; }
  };
}
