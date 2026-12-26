import { lookFolders } from "./folder-look.js";

export type QuickSuggestion = { command: string; best: boolean };

// Only these literal names can reach a command. Never copy a script body, recipe,
// workflow command, package manager version or an arbitrary key into a shell.
const scripts = ["check:quick", "quickcheck", "quick-check", "test:quick", "test:fast", "typecheck", "type-check", "check-types", "tsc", "check", "lint", "test:unit", "test"];
const targets = ["check-quick", "quick-check", "quick", "test-fast", "typecheck", "check", "lint", "test"];
const checks = ["cargo check", "cargo check --workspace", "go test ./...", "go vet ./...", "ruff check .", "python -m pytest", "pytest", "pytest -q", "cargo test"];

function packageChecks(files: Record<string, string>): string[] {
  const text = files["package.json"];
  if (!text) return [];
  try {
    const pkg = JSON.parse(text);
    const manager = typeof pkg?.packageManager === "string" ? pkg.packageManager.split("@")[0] : "";
    const runner = ["npm", "yarn", "pnpm", "bun"].find(one => one === manager)
      ?? ("pnpm-lock.yaml" in files ? "pnpm" : "yarn.lock" in files ? "yarn" : "bun.lock" in files || "bun.lockb" in files ? "bun" : "npm");
    return scripts.filter(name => {
      const value = pkg?.scripts?.[name];
      return typeof value === "string" && value.trim() !== "" && !value.includes("no test specified");
    }).map(name => runner === "npm" || runner === "bun" ? runner + " run " + name : runner + " " + name);
  } catch { return []; }
}

function candidates(files: Record<string, string>): string[] {
  const make = files["Makefile"] ?? "";
  const project = [
    ...packageChecks(files),
    ...targets.filter(name => new RegExp("^" + name + "[ \\t]*:", "m").test(make)).map(name => "make " + name),
  ];
  if (/^[ \t]*\[(?:package|workspace)\]/m.test(files["Cargo.toml"] ?? "")) project.push("cargo check");
  if (/^[ \t]*module[ \t]+\S/m.test(files["go.mod"] ?? "")) project.push("go test ./...");
  const py = files["pyproject.toml"] ?? "";
  if (/^[ \t]*\[tool\.ruff[.\]]/m.test(py)) project.push("ruff check .");
  if (/^[ \t]*\[tool[.]mypy\]/m.test(py)) project.push("mypy .");
  if (/\bpytest\b/.test(py)) project.push("python -m pytest");

  // Recognise only whole, simple steps. Flags, shell operators and expressions
  // outside the fixed vocabulary are never passed through, even quoted.
  const ci = new Set<string>();
  for (const [name, body] of Object.entries(files)) {
    if (!/\.ya?ml$/i.test(name)) continue;
    for (const line of body.split("\n")) {
      const step = line.trim().replace(/^-\s+/, "").replace(/^(?:run|script):\s+/, "");
      if (step.length <= 64) ci.add(step === "npm test" ? "npm run test" : step);
    }
  }
  const known = [...project, ...checks, ...targets.map(name => "make " + name),
    ...["npm run ", "pnpm ", "yarn ", "bun run "].flatMap(prefix => scripts.map(name => prefix + name))];
  const preferred = project.filter(one => one.includes("quick") || one.endsWith("fast"));
  return [...new Set([...preferred, ...known.filter(one => ci.has(one)), ...project])].slice(0, 3);
}

/** Read an admitted checkout once, off the console thread. No repository tools, no writes. */
export async function suggestQuickChecks(repo: string): Promise<QuickSuggestion[]> {
  const read = await lookFolders({ op: "quickChecks", path: repo }, { deadlineMs: 750 });
  if (!read.ok || !read.value || typeof read.value !== "object" || !Object.values(read.value).every(one => typeof one === "string")) return [];
  return candidates(read.value as Record<string, string>).map((command, index) => ({ command, best: index === 0 }));
}
