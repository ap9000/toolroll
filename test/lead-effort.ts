import { onTestFinished } from "vitest";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const astra = "gpt-6.3-astra";

export function leadModels(home = homedir(), persistent = true) {
  if (home === homedir()) onTestFinished(() => rmSync(join(home, ".codex", "models_cache.json"), { force: true }));
  mkdirSync(join(home, ".codex"), { recursive: true });
  writeFileSync(join(home, ".codex", "models_cache.json"), JSON.stringify({ models: [
    { slug: astra, visibility: "list", supported_reasoning_levels: ["low", "high", ...(persistent ? [{ effort: "persistent" }] : [])] },
    { slug: "gpt-5.4-mini", visibility: "list", supported_reasoning_levels: ["low"] },
    { slug: "gpt-6.2-astra", visibility: "list", supported_reasoning_levels: ["high"] },
  ] }));
}
