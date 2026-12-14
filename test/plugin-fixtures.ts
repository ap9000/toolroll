import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
export const pluginSkill = (name = "notes", body = "Write concise release notes.") => `---\nname: ${name}\ndescription: Release notes\n---\n${body}\n`;
export function writePlugin(folder: string, files: Record<string, string>): void {
  for (const [path, content] of Object.entries(files)) { mkdirSync(dirname(join(folder, path)), { recursive: true }); writeFileSync(join(folder, path), content); }
}
/** Immutable Git Trees/Blobs fixture; no git, network, tokens or outside files. */
export function pluginGithub(files: Record<string, string>, options: { commit?: string; treePath?: string; mode?: string; tamper?: boolean; raw?: boolean | "tamper"; requests?: string[] } = {}): typeof fetch {
  const commit = options.commit ?? "a".repeat(40);
  const blobs = new Map<string, Buffer>();
  const tree = Object.entries(files).map(([path, text]) => {
    const raw = Buffer.from(text), sha = createHash("sha1").update(`blob ${raw.length}\0`).update(raw).digest("hex");
    blobs.set(sha, raw);
    return { path: options.treePath ?? path, sha, size: raw.length, type: "blob", mode: options.mode ?? "100644" };
  });
  return (async (input, init) => {
    if (init?.redirect !== "error") throw Error("Redirects must be refused.");
    const url = String(input);
    options.requests?.push(url);
    const rawBase = `https://raw.githubusercontent.com/acme/notes/${commit}/`;
    if (url.startsWith(rawBase)) {
      // raw.githubusercontent.com: off unless asked, so the API fallback stays covered.
      if (!options.raw) return new Response("Not Found", { status: 404 });
      const path = url.slice(rawBase.length).split("/").map(decodeURIComponent).join("/");
      const text = files[path];
      if (text === undefined) return new Response("Not Found", { status: 404 });
      return new Response(options.raw === "tamper" ? `${text}tampered` : text);
    }
    const base = "https://api.github.com/repos/acme/notes";
    if (!url.startsWith(base)) throw Error("Unexpected host or repository.");
    const path = url.slice(base.length);
    let data: unknown;
    if (!path) data = { default_branch: "main" };
    else if (path === "/commits/main") data = { sha: commit };
    else if (path === `/git/trees/${commit}?recursive=1`) data = { tree, truncated: false };
    else if (path.startsWith("/git/blobs/")) {
      const raw = blobs.get(path.slice(11));
      if (!raw) throw Error("Unknown fixture blob.");
      data = { encoding: "base64", content: (options.tamper ? Buffer.concat([raw, Buffer.from("tampered")]) : raw).toString("base64") };
    } else throw Error("Unknown fixture request.");
    return new Response(JSON.stringify(data), { headers: { "Content-Type": "application/json" } });
  }) as typeof fetch;
}
