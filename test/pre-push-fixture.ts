import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { onTestFinished } from "vitest";
import { gitIn, repoWith } from "./release-check-fixture.js";

const JUDGES = ["pre-push", "check-part", "gate-premerge", "quick-check", "guard-checks", "review-lint", "clean-gates", "gate-changes", "deploy-git", "install-pre-push", "build-copies", "journey-words"];

/** A build whose pages make `requests` requests when page.ts says "split", else 6. */
export const SIZES = (requests: number) => `import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
for (const made of ["src/design/token", "swift/ToolrollShared/Sources/ToolrollSharedUI/token", "tui/crates/toolroll-tui/src/theme_defaults.rs"]) if (readFileSync("design/token", "utf8") !== readFileSync(made, "utf8")) throw Error("stale");
mkdirSync("dist", {recursive: true});
writeFileSync("dist/count", readFileSync("src/browser/page.ts", "utf8").includes("split") ? "${requests}" : "6");`;

const judge = `import { appendFileSync, readFileSync } from "node:fs";
appendFileSync(process.env.WIRE_RAN + "-sizes", "ran\\n");
const limit = JSON.parse(readFileSync("test/perf/speed-ceilings.json", "utf8")).resources.Flows.criticalRequests;
const requests = Number(readFileSync("dist/count"));
if (process.env.NO_BROWSER) throw Error("Needs Playwright and its browser: npx playwright install chromium");
if (requests > limit) { console.error("\\nOver budget:\\n  Flows: " + requests + " critical requests, over its " + limit + "\\nRaising a ceiling is deliberate."); process.exitCode = 1; }
`;

/** A project in `dir` whose main has the hook's rules, with the hook installed, and a commit that changes a page.
 * `beside` is Git's hooks folder. */
export function hookedRepo(dir: string) {
  const repo = join(dir, "project"), server = join(dir, "server.git"), beside = join(repo, ".git/hooks");
  mkdirSync(repo);
  gitIn(dir, "init", "-q", "--bare", server);
  const base = repoWith(repo, {
    ...Object.fromEntries(JUDGES.map(name => [`scripts/${name}.mjs`, readFileSync(`scripts/${name}.mjs`, "utf8")])),
    ".github/workflows/wire-budgets.yml": readFileSync(".github/workflows/wire-budgets.yml", "utf8"),
    ".githooks/pre-push": readFileSync(".githooks/pre-push", "utf8"),
    ".gitignore": "node_modules\n",
    "scripts/gate-files.json": '{"gates":[{"path":"scripts/gate-files.json"},{"path":"gate.txt"},{"path":"test/perf/*ceilings.json"}]}',
    "scripts/review-baseline.json": '{"clock":{},"reads":{}}',
    "package.json": JSON.stringify({ scripts: { "test:perf:wire": "node wire.mjs", "build:dist": "node scripts/browser-build.mjs", "test:perf:size": "npm run build:dist && node scripts/speed-budget.mjs" } }),
    // Stands in for the page budgets: it fails on one word, and says that it ran.
    "wire.mjs": 'import { appendFileSync, readFileSync } from "node:fs";\nappendFileSync(process.env.WIRE_RAN, "ran\\n");\nif (readFileSync("src/browser/page.ts", "utf8").includes("heavy")) process.exitCode = 1;\n',
    // Stands in for the page sizes: a build that says what one page loads, against its limit.
    "scripts/browser-build.mjs": SIZES(8),
    "scripts/speed-budget.mjs": judge,
    "design/token": "one", "src/design/token": "one", "swift/ToolrollShared/Sources/ToolrollSharedUI/token": "one", "tui/crates/toolroll-tui/src/theme_defaults.rs": "one",
    "test/perf/speed-ceilings.json": '{\n  "resources": {\n    "Flows": { "criticalRequests": 6 }\n  }\n}\n',
    "src/browser/page.ts": "export const n = 0;\n",
  }, { "src/browser/page.ts": "export const n = 1;\n" });
  gitIn(repo, "update-ref", "refs/remotes/origin/main", base);
  gitIn(repo, "remote", "add", "origin", server);
  for (const name of ["typescript-parser", "yaml"]) cpSync(join("node_modules", name), join(repo, "node_modules", name), { recursive: true });
  const installed = spawnSync(process.execPath, [join(repo, "scripts/install-pre-push.mjs"), ".git"], { cwd: repo, encoding: "utf8" });
  if (installed.status !== 0) throw Error(installed.stderr);
  const commit = (files: Record<string, string>, message: string) => {
    for (const [path, text] of Object.entries(files)) { mkdirSync(dirname(join(repo, path)), { recursive: true }); writeFileSync(join(repo, path), text); }
    gitIn(repo, "add", ".");
    gitIn(repo, "commit", "-qm", message);
  };
  return { repo, server, beside, commit, wireRan: join(dir, "wire-ran") };
}

/** That project for one test, with a home folder of its own. */
export const hooked = () => {
  const dir = mkdtempSync(join(tmpdir(), "hooked-"));
  onTestFinished(() => { rmSync(dir, { recursive: true, force: true }); });
  const made = hookedRepo(dir), home = join(dir, "home");
  mkdirSync(home);
  /** As Git starts it: the remote's name, the address it will really send to, and the branch on standard input. */
  const ask = (address: string, command = [join(made.beside, "pre-push")]) => spawnSync(command[0]!, [...command.slice(1), "origin", address], {
    cwd: made.repo, encoding: "utf8", input: `refs/heads/x ${gitIn(made.repo, "rev-parse", "HEAD")} refs/heads/x ${"0".repeat(40)}\n`, env: { ...process.env, HOME: home, WIRE_RAN: made.wireRan },
  });
  return { ...made, dir, home, ask, wireRuns: () => existsSync(made.wireRan) ? readFileSync(made.wireRan, "utf8").split("\n").length - 1 : 0 };
};
