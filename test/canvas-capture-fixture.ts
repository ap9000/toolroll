import { createHash } from "node:crypto";
import { existsSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const sha = (bytes: string | Buffer): string => createHash("sha256").update(bytes).digest("hex");

export function approveStatic(home: string, repo: string, html = "<h1>Work</h1>", overrides: Record<string, unknown> = {}) {
  const dir = join(home, ".config/toolroll/canvas");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, sha(repo) + ".json");
  mkdirSync(join(repo, "dist"), { recursive: true });
  writeFileSync(join(repo, "dist/work.html"), html);
  const terms = JSON.stringify({
    arguments: ["--headless=new", "--disable-gpu", "--hide-scrollbars"],
    executable: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    project: repo,
    routes: [{ file: "dist/work.html", path: "/work", sha256: sha(html) }],
    schema: "toolroll.canvas-static/v1",
    surface: "web",
    viewports: ["1440x900", "390x844"],
    ...overrides,
  });
  writeFileSync(file, JSON.stringify({ digest: sha(terms), terms }), { mode: 0o600 });
  return file;
}

export function approveServer(home: string, project: string, overrides: Record<string, unknown> = {}) {
  const dir = join(home, ".config/toolroll/canvas");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, sha(project) + ".json");
  const folder = String(overrides.folder ?? project);
  const tool = String(overrides.command ?? "npm run dev");
  const port = Number(overrides.port ?? 5173);
  const isVite = tool === "npm run dev";
  const entry = join(folder, isVite ? "node_modules/.bin/vite" : tool.split(" ")[1]!);
  if (realpathSync(folder) === folder && !existsSync(entry)) {
    if (isVite) mkdirSync(join(folder, "node_modules/.bin"), { recursive: true });
    writeFileSync(entry, "");
  }
  const argv = isVite ? [entry, "--host", "127.0.0.1", "--port", String(port), "--strictPort"] : [entry];
  const terms = JSON.stringify({
    argv, schema: "toolroll.canvas-server/v1", surface: "web", project, folder: project, port: 5173,
    command: "npm run dev", script: "vite", routes: ["/", "/work"],
    viewports: ["1440x900", "390x844"], ...overrides,
  });
  writeFileSync(file, JSON.stringify({ terms, digest: sha(terms) }), { mode: 0o600 });
  return file;
}
