#!/usr/bin/env node
/**
 * Compile TypeScript and build browser assets in parallel (`tsc -p tsconfig.build.json` and
 * `scripts/browser-build.mjs` write disjoint paths: `tsconfig.json` excludes `src/browser`, while
 * `browser-build.mjs` writes only `dist/browser` and `dist/ssr-workspace.js`). `package.json` runs
 * `scripts/postbuild.mjs` immediately after this script.
 */
import { verifyDesignFiles } from "./design-tokens.mjs";
import { spawn } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const tscBin = join(root, "node_modules", "typescript", "bin", "tsc");

function runNode(script, args) {
  return new Promise((done, fail) => {
    const child = spawn(process.execPath, [script, ...args], { cwd: root, stdio: "inherit" });
    child.once("error", fail);
    child.once("exit", (code, signal) => {
      if (code === 0) done();
      else fail(new Error(`${script} ${args.join(" ")} exited with ${code ?? signal}`));
    });
  });
}

verifyDesignFiles();
await Promise.all([
  runNode(tscBin, ["-p", "tsconfig.build.json"]),
  runNode(join(root, "scripts", "browser-build.mjs"), []),
]);
