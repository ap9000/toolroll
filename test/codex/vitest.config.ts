import { delimiter, join, resolve } from "node:path";
import { existsSync } from "node:fs";
import { defineConfig } from "vitest/config";
import base from "../../vitest.config.js";

declare module "vitest" { export interface ProvidedContext { codex: string } }

// Tests get a PATH without the person's agents, so the Codex to check is found here.
const codex = (process.env["PATH"] ?? "").split(delimiter).map(dir => join(dir, "codex")).find(file => existsSync(file)) ?? "";

/**
 * What the installed Codex does with a hook (`npm run test:codex-hook`, docs/TESTING.md "Codex and its hook"). Run it by
 * hand after a Codex update: it needs Codex and macOS, so no required check has it. No turn is paid for: a stand-in
 * model on this computer answers, and nothing else can be reached.
 */
export default defineConfig({
  ...base,
  root: resolve(import.meta.dirname, "../.."),
  test: {
    ...base.test, include: ["test/codex/**/*.test.ts"], maxWorkers: 1, globalSetup: ["./test/temp-root.ts"],
    provide: { ...base.test?.provide, codex },
  },
});
