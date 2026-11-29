import { describe, expect, it } from "vitest";
import { readCheckRuns } from "./release-adapters.js";

// The main road reads its release commit's pull request checks after the merge, when GitHub has emptied each
// pull_request run's `pull_requests` (the branch is deleted). These drive readCheckRuns with that real shape.
const REPO = "o/r", SHA = "a".repeat(40), BRANCH = "release-9.9.9";
const API = `https://api.github.com/repos/${REPO}`;

type Pull = { number: number; base: string; repo: string; head: string; ref: string; from: string };
const intoMain: Pull = { number: 542, base: "main", repo: API, head: SHA, ref: BRANCH, from: REPO };

function world(options: { pulls?: Pull[]; runPrs?: { number: number; repo: string }[]; bases?: string[]; timeline?: string[] } = {}) {
  const asked: string[] = [];
  const run = async (_command: string, args: readonly string[]) => {
    const path = args[4]!;
    asked.push(path);
    const line = (value: unknown) => JSON.stringify(value);
    if (path.startsWith(`repos/${REPO}/commits/${SHA}/check-runs`))
      return { code: 0, stderr: "", stdout: line({ id: 1, name: "node 22 · ubuntu-latest", status: "completed", conclusion: "success", app: "github-actions", suite: 10, head: SHA }) };
    if (path.startsWith(`repos/${REPO}/actions/runs?head_sha=${SHA}`))
      return { code: 0, stderr: "", stdout: line({ suite: 10, workflow: 5, path: ".github/workflows/ci.yml", head: SHA, event: "pull_request", branch: BRANCH, bases: options.bases ?? [], prs: options.runPrs ?? [] }) };
    if (path.startsWith(`repos/${REPO}/commits/${SHA}/pulls`))
      return { code: 0, stderr: "", stdout: (options.pulls ?? [intoMain]).map(line).join("\n") };
    if (/^repos\/o\/r\/issues\/\d+\/timeline/.test(path)) return { code: 0, stderr: "", stdout: (options.timeline ?? ["committed", "merged"]).join("\n") };
    return { code: 1, stderr: `unexpected ${path}`, stdout: "" };
  };
  return { run, asked };
}

describe("readCheckRuns after the release pull request merged", () => {
  it("binds the workflow through the commit's own pull request into main", async () => {
    const w = world();
    const [check] = await readCheckRuns(w.run, "gh", REPO, SHA);
    expect(check!.workflowPath).toBe(".github/workflows/ci.yml");
    expect(w.asked.some(path => path.startsWith(`repos/${REPO}/commits/${SHA}/pulls`))).toBe(true);
  });

  it("doesn't ask for the commit's pull requests while the run still names its own", async () => {
    const w = world({ runPrs: [{ number: 542, repo: API }], bases: ["main"] });
    const [check] = await readCheckRuns(w.run, "gh", REPO, SHA);
    expect(check!.workflowPath).toBe(".github/workflows/ci.yml");
    expect(w.asked.some(path => path.includes("/pulls"))).toBe(false);
  });

  it("binds nothing when a pull request from that head targets another branch", async () => {
    const w = world({ pulls: [intoMain, { ...intoMain, number: 543, base: "next" }] });
    expect((await readCheckRuns(w.run, "gh", REPO, SHA))[0]!.workflowPath).toBeNull();
  });

  it("binds nothing when a fork's pull request has the same branch and head", async () => {
    const w = world({ pulls: [intoMain, { ...intoMain, number: 544, from: "someone/r" }] });
    expect((await readCheckRuns(w.run, "gh", REPO, SHA))[0]!.workflowPath).toBeNull();
  });

  it("binds nothing when the pull request's base was ever changed", async () => {
    const w = world({ timeline: ["committed", "base_ref_changed", "merged"] });
    expect((await readCheckRuns(w.run, "gh", REPO, SHA))[0]!.workflowPath).toBeNull();
  });

  it("binds nothing when no pull request had exactly this head on the run's branch", async () => {
    for (const pulls of [[], [{ ...intoMain, head: "b".repeat(40) }], [{ ...intoMain, ref: "other" }]]) {
      const w = world({ pulls });
      expect((await readCheckRuns(w.run, "gh", REPO, SHA))[0]!.workflowPath).toBeNull();
    }
  });
});
