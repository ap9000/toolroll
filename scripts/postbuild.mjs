#!/usr/bin/env node
/**
 * The execute bit tsc does not set.
 *
 * This was `chmod +x dist/cli.js` in the build script, which does not exist on
 * Windows — so a build that had entirely succeeded exited 1 and reported
 * itself as a failure. The bit still matters on POSIX, where `nightorders
 * link` makes a symlink to this file and the shell refuses to run it without.
 */

import { chmod, copyFile, mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { realpathSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** Owner, group, and other execute — the same bits npm sets on a package bin. */
const EXECUTABLE_BITS = 0o111;

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

// The Windows Job Object helper is PowerShell — tsc ignores it, and
// containment.ts resolves it as a sibling, so dist needs its own copy.
await copyFile(resolve(root, "src", "job-object-helper.ps1"), resolve(root, "dist", "job-object-helper.ps1"));
// Keep both sheets on the first paint path small. Preserve selectors, values and rule order.
await mkdir(resolve(root, "dist", "design"), { recursive: true });
{
  const { transform } = await import("esbuild");
  for (const sheet of ["kit.css", "tokens.css"]) {
    const source = await readFile(resolve(root, "src", "design", sheet), "utf8");
    const { code } = await transform(source, { loader: "css", minifyWhitespace: true });
    await writeFile(resolve(root, "dist", "design", sheet), code);
  }
}
// The deployment phase table is one JSON file; deploy-phase.js reads it as a sibling (the deploy scripts read src's copy).
await copyFile(resolve(root, "src", "deploy-phase-data.json"), resolve(root, "dist", "deploy-phase-data.json"));
// Inert git-lfs config keys are one JSON table shared by teardown-git.js and the Rust toolroll-engine binary.
await copyFile(resolve(root, "src", "lfs-allowlist.json"), resolve(root, "dist", "lfs-allowlist.json"));
// Shared keychain-free Chromium launch args (also passed to `@playwright/mcp` via `--config` / `PLAYWRIGHT_MCP_CONFIG`).
await copyFile(resolve(root, "src", "chrome-launch-config.json"), resolve(root, "dist", "chrome-launch-config.json"));
// Shared npm release metadata & direct-HTTPS transport helper (used by both dist/release-tarball.js and scripts/npm-cdn-wait.mjs).
await copyFile(resolve(root, "src", "npm-release-shared.mjs"), resolve(root, "dist", "npm-release-shared.mjs"));
// Runtime capabilities read by toolroll update on restore/rollback to decide whether the target dist adopts live run hosts.
await writeFile(resolve(root, "dist", "capabilities.json"), JSON.stringify({ v: 1, adoptRunHost: true, custodyReceipts: true, claudePipe: true, runHostProtocol: [1] }, null, 2) + "\n");
// The published build emits no declarations (tsconfig.build.json); an older build's stay in dist until removed here, or
// they would ship and leave this dist unlike a clean build's.
for (const name of await readdir(resolve(root, "dist"), { recursive: true })) {
  if (/\.d\.ts(?:\.map)?$/.test(name)) await rm(resolve(root, "dist", name));
}

// tsc emits the server one file per module, unminified. Each ships minified, whitespace and syntax only: no name is
// renamed, so a stack trace names the source's functions (and a function serialized with toString stays whole).
// dist/browser and ssr-workspace.js are esbuild bundles, minified already; dist/tui holds the workbench binaries.
{
  const { transform } = await import("esbuild");
  const dist = resolve(root, "dist");
  const modules = (await readdir(dist, { recursive: true })).filter(name => name.endsWith(".js") && !/^(browser|tui|engine)[\\/]/.test(name) && name !== "ssr-workspace.js");
  await Promise.all(modules.map(async name => {
    const file = resolve(dist, name);
    const { code } = await transform(await readFile(file, "utf8"), { loader: "js", minifyWhitespace: true, minifySyntax: true, charset: "utf8", target: "esnext", sourcefile: name });
    await writeFile(file, code);
  }));
}

if (process.platform !== "win32") {
  for (const name of ["bin.js", "cli.js"]) {
    const file = resolve(root, "dist", name);
    const stats = await stat(file);
    const wanted = stats.mode | EXECUTABLE_BITS;
    if (wanted !== stats.mode) await chmod(file, wanted);
  }
}

// The final gate retains this build's tree identity. Commit metadata can differ
// after a prepared tree is materialized; compare trees to identify its contents.
try {
  const git = (...args) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  if (realpathSync(git("rev-parse", "--show-toplevel")) !== realpathSync(root)) throw Error("outside checkout");
  const head = git("rev-parse", "--verify", "HEAD"), tree = git("rev-parse", "--verify", "HEAD^{tree}");
  if (![head, tree].every(value => /^[a-f0-9]{40,64}$/.test(value))) throw Error("unknown identity");
  git("diff", "--quiet", "--no-ext-diff", "--no-textconv", "HEAD", "--");
  console.log(`Build source: ${JSON.stringify({ head, tree, trackedClean: true })}`);
} catch {
  console.log("Build source: unavailable (no clean Git checkout)");
}
