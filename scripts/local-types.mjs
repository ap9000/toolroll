// Local checks only. Quick, release, publish and CI all keep the cold npm run typecheck.
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";

const projects = new Map([["app", "tsconfig.json"], ["browser", "tsconfig.browser.json"], ["test", "tsconfig.test.json"]]);

export function typeArgs(name, env = process.env) {
  const project = projects.get(name);
  if (!project) throw new Error(`Unknown typecheck project: ${name}`);
  const args = ["--noEmit", "-p", project];
  if (env.CI || env.GITHUB_ACTIONS || env.TOOLROLL_TASK_BASE || env.TOOLROLL_CHECK_GATE || env.TOOLROLL_RELEASE_BUILD) return args;
  // node_modules may be shared by several worktrees. evidence/ is ignored and belongs to this one.
  return [...args, "--incremental", "--tsBuildInfoFile", `evidence/types/${name}.tsbuildinfo`];
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const names = process.argv.slice(2);
  for (const name of names.length ? names : ["app", "browser"]) {
    const result = spawnSync(process.execPath, ["node_modules/typescript/bin/tsc", ...typeArgs(name)], { stdio: "inherit" });
    if (result.error) throw result.error;
    if (result.status !== 0) { process.exitCode = result.status ?? 1; break; }
  }
}
