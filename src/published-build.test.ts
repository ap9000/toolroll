import { describe, test, expect } from "vitest";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { builtinModules } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { build } from "esbuild";

/** The published build (tsconfig.build.json, scripts/postbuild.mjs): dist JavaScript only. The suite's global setup
 * builds dist before any test runs (test/ensure-build.ts). */
const DIST = resolve("dist");
const files = (readdirSync(DIST, { recursive: true }) as string[]).map(name => name.split("\\").join("/"));
const packageOf = (path: string) => path.split("/").slice(0, path.startsWith("@") ? 2 : 1).join("/");

/**
 * Collect every external package name reachable from `entryPoints` in one esbuild graph pass.
 *
 * Passing all ~900 dist files as separate `entryPoints` forces esbuild to emit ~900 full bundles in memory
 * (taking >90 s on slow Linux CI shards) only to discard the output. One synthetic entry that namespace-imports
 * and re-exports every shipped file with `treeShaking: false` walks the exact same module graph once (~0.3 s).
 */
async function reachedExternalPackages(entryPoints: readonly string[], resolveDir: string): Promise<Set<string>> {
  const contents = entryPoints.map((file, i) => `import * as _m${i} from ${JSON.stringify(file)}; export { _m${i} };`).join("\n");
  const { metafile } = await build({
    stdin: { contents, resolveDir },
    treeShaking: false,
    bundle: true,
    write: false,
    platform: "node",
    format: "esm",
    packages: "external",
    metafile: true,
    logLevel: "silent",
  });
  return new Set(Object.values(metafile.inputs).flatMap(input => input.imports.filter(one => one.external).map(one => packageOf(one.path))));
}

describe("the published build", () => {
  test("ships no type declarations: nothing reads them (no types or exports in package.json), and they were half its files", () => {
    const manifest = JSON.parse(readFileSync(resolve("package.json"), "utf8")) as Record<string, unknown>;
    expect(manifest["types"] ?? manifest["typings"] ?? manifest["exports"]).toBeUndefined();
    // An older build's declarations are removed too, so a reused checkout packs what a clean one does.
    expect(files.filter(name => /\.d\.ts(?:\.map)?$/.test(name))).toEqual([]);
    expect(files.filter(name => name.endsWith(".map"))).toEqual([]);
  });

  test("pins undici as a direct dependency equal to the override, so global installs get the version #280 chose", () => {
    // package.json `overrides` reach only this checkout's installs, never `npm i -g toolroll` or npx. @slack/socket-mode
    // takes undici as a peer (^7 || ^8); undici 8 needs Node >= 22.19, and Toolroll supported >= 22.13 when #280 chose 7. The direct, exact
    // dependency is what makes npm 10, 11 and 12 install 7.30.1 for everyone; nothing in src imports it.
    const manifest = JSON.parse(readFileSync(resolve("package.json"), "utf8")) as { dependencies: Record<string, string>; overrides: Record<string, Record<string, string>> };
    const lock = JSON.parse(readFileSync(resolve("package-lock.json"), "utf8")) as { packages: Record<string, { version?: string }> };
    const pinned = manifest.dependencies["undici"];
    expect(pinned).toMatch(/^\d+\.\d+\.\d+$/);
    expect(pinned).toBe(manifest.overrides["@slack/socket-mode"]?.["undici"]);
    expect(lock.packages["node_modules/undici"]?.version).toBe(pinned);
  });

  test("ships no source comments, and still runs as the bin (the shebang stays)", () => {
    for (const name of ["bin.js", "cli.js", "serve.js", "store.js"]) {
      const text = readFileSync(join(DIST, name), "utf8");
      expect(text.includes("/**"), name).toBe(false);
      expect(/^[ \t]+(?:const|let|return|if)\b/m.test(text), `${name} is minified`).toBe(false);
      if (name === "bin.js" || name === "cli.js") expect(text.startsWith("#!/usr/bin/env node\n"), name).toBe(true);
    }
  });

  test("reaches no package outside dependencies: an installed package has no devDependency (React ships inside the SSR bundle)", async () => {
    const manifest = JSON.parse(readFileSync(resolve("package.json"), "utf8")) as { files: string[]; dependencies: Record<string, string>; optionalDependencies?: Record<string, string> };
    const installed = new Set([...Object.keys(manifest.dependencies), ...Object.keys(manifest.optionalDependencies ?? {})]);
    const unpacked = manifest.files.filter(one => one.startsWith("!")).map(one => one.slice(1));
    // Every module the package ships, each an entry: the CLI, the console, the child scripts it starts and the SSR bundle.
    const entryPoints = files.filter(name => name.endsWith(".js") && !/^(browser|tui|engine)\//.test(name) && !unpacked.includes(`dist/${name}`)).map(name => join(DIST, name));
    const reached = await reachedExternalPackages(entryPoints, DIST);
    expect([...reached].filter(name => !name.startsWith("node:") && !builtinModules.includes(name) && !installed.has(name)).sort()).toEqual([]);
  });

  test("single-pass reachability still catches static, unused-export, dynamic, scoped and require imports", async () => {
    const dir = mkdtempSync(join(tmpdir(), "so-published-reach-"));
    try {
      const a = join(dir, "a.js"), b = join(dir, "b.js"), c = join(dir, "c.js");
      writeFileSync(a, `import { x } from "unlisted-static";\nexport function unused() { return x(); }\n`);
      writeFileSync(b, `export const load = () => import("@scope/unlisted-dyn/subpath");\n`);
      writeFileSync(c, `export const req = () => require("unlisted-cjs");\n`);
      const reached = await reachedExternalPackages([a, b, c], dir);
      expect([...reached].sort()).toEqual(["@scope/unlisted-dyn", "unlisted-cjs", "unlisted-static"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
