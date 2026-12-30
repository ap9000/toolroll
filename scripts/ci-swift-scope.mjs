#!/usr/bin/env node
/**
 * Whether a pull request's Swift tests and iPhone app builds run (.github/workflows/ios.yml):
 *
 *   node <trusted copy>/scripts/ci-swift-scope.mjs decide --base <sha> --head <sha> --root <checkout>
 *
 * prints `tests=run|skip` and `app=run|skip` (for $GITHUB_OUTPUT) and says why on stderr. It compares the merge base with
 * the head commit. A diff it can't read runs both.
 *
 * `swift tests` is one of main's required checks, so its workflow starts on every pull request and this decides what a Mac
 * is needed for. A Swift test that reads a file from elsewhere in the repository needs that file in READ_BY_TESTS
 * (ci-workflow.test.ts looks for them).
 *
 * Trust: the workflow runs the base revision's copy, and none of the candidate's code. Git runs through the same hardened
 * read as scripts/ci-scope.mjs.
 */
import { readGit } from "./deploy-git.mjs";

const SHA = /^[0-9a-f]{40}$/;
/** In an app's folders, but in no build or test. */
const APART = ["ios/README.md", "swift/README.md", "ios/scripts/capture-ci-screenshots.sh"];
/** What the app is built from, and the workflow that builds it. */
const APP = ["ios/", "swift/", "test/fixtures/companion-", ".github/workflows/ios.yml"];
/** What only the tests need: files they read by path, and what decides whether they run. */
const READ_BY_TESTS = ["src/secret-shapes.ts", "test/fixtures/engine-api/", "test/fixtures/lead-effort.json", "test/fixtures/live-words.json", "test/fixtures/alert-places.json", ".github/workflows/mac-priority.yml", "scripts/ci-swift-scope.mjs"];

const touches = (changed, prefixes) => changed.some(path => !APART.includes(path) && prefixes.some(prefix => path.startsWith(prefix)));

/** Every path between the merge base and the head, both names of a renamed file, or null when git can't say. */
export function pullRequestPaths(git, base, head) {
  if (!SHA.test(base ?? "") || !SHA.test(head ?? "")) return null;
  try {
    const from = git(["merge-base", base, head]).trim();
    if (!SHA.test(from)) return null;
    const raw = git(["diff", "--name-only", "--no-renames", "-z", from, head, "--"]);
    return raw === "" || raw.endsWith("\0") ? raw.split("\0").filter(path => path !== "") : null;
  } catch { return null; }
}

/** The decision and why. `changed` is null when the diff couldn't be read. */
export function swiftScope(changed) {
  if (!Array.isArray(changed) || changed.length === 0) return { tests: true, app: true, why: changed?.length === 0 ? "the diff is empty" : "the diff couldn't be read" };
  const app = touches(changed, APP), tests = app || touches(changed, READ_BY_TESTS);
  return { tests, app, why: app ? "the change touches the apps" : tests ? "the change touches a file the Swift tests read" : "nothing here is built or read by the Swift tests" };
}

const flag = (args, name) => { const at = args.indexOf(`--${name}`); return at === -1 ? undefined : args[at + 1]; };

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  const [command, ...args] = process.argv.slice(2);
  if (command !== "decide") { console.error("usage: ci-swift-scope.mjs decide --base <sha> --head <sha> --root <checkout>"); process.exit(2); }
  const git = argv => readGit(["-C", flag(args, "root") ?? "."], argv, { PATH: process.env.PATH ?? "/usr/bin:/bin" });
  const { tests, app, why } = swiftScope(pullRequestPaths(git, flag(args, "base"), flag(args, "head")));
  console.error(`Swift tests: ${tests ? "run" : "not needed"}, iPhone app builds: ${app ? "run" : "not needed"}: ${why}`);
  console.log(`tests=${tests ? "run" : "skip"}\napp=${app ? "run" : "skip"}`);
}
