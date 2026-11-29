import { describe, expect, it } from "vitest";
import { readCheckRuns } from "./release-adapters.js";

// The main road reads its release commit's pull request checks after the merge, when GitHub has emptied each
// pull_request run's `pull_requests` (the branch is deleted). These drive readCheckRuns with that real shape.
const REPO = "o/r", SHA = "a".repeat(40), BRANCH = "release-9.9.9";
const API = `https://api.github.com/repos/${REPO}`;

type Pull = { number: number; base: string; repo: string; label: string };
const intoMain: Pull = { number: 542, base: "main", repo: API, label: `o:${BRANCH}` };

function world(options: { pulls?: Pull[]; runPrs?: { number: number; repo: string }[]; bases?: string[]; timeline?: string[]; from?: string | null } = {}) {
  const asked: string[] = [];
  const run = async (_command: string, args: readonly string[]) => {
    const path = args[4]!;
    asked.push(path);
    const line = (value: unknown) => JSON.stringify(value);
    if (path.startsWith(`repos/${REPO}/commits/${SHA}/check-runs`))
      return { code: 0, stderr: "", stdout: line({ id: 1, name: "node 22 · ubuntu-latest", status: "completed", conclusion: "success", app: "github-actions", suite: 10, head: SHA }) };
    if (path.startsWith(`repos/${REPO}/actions/runs?head_sha=${SHA}`))
      return { code: 0, stderr: "", stdout: line({ suite: 10, workflow: 5, path: ".github/workflows/ci.yml", head: SHA, event: "pull_request", branch: BRANCH, from: options.from === undefined ? REPO : options.from, bases: options.bases ?? [], prs: options.runPrs ?? [] }) };
    if (path === `repos/${REPO}/pulls?state=all&head=o:${BRANCH}&per_page=100`)
      return { code: 0, stderr: "", stdout: (options.pulls ?? [intoMain]).map(line).join("\n") };
    if (/^repos\/o\/r\/issues\/\d+\/timeline/.test(path)) return { code: 0, stderr: "", stdout: (options.timeline ?? ["committed", "merged"]).join("\n") };
    return { code: 1, stderr: `unexpected ${path}`, stdout: "" };
  };
  return { run, asked };
}

const askedPulls = (asked: string[]) => asked.some(path => path.startsWith(`repos/${REPO}/pulls?`));

describe("readCheckRuns after the release pull request merged", () => {
  it("binds the workflow when every pull request ever opened from the run's branch is into main", async () => {
    const w = world();
    const [check] = await readCheckRuns(w.run, "gh", REPO, SHA);
    expect(check!.workflowPath).toBe(".github/workflows/ci.yml");
    expect(askedPulls(w.asked)).toBe(true);
  });

  it("doesn't look the branch up while the run still names its own pull request", async () => {
    const w = world({ runPrs: [{ number: 542, repo: API }], bases: ["main"] });
    const [check] = await readCheckRuns(w.run, "gh", REPO, SHA);
    expect(check!.workflowPath).toBe(".github/workflows/ci.yml");
    expect(askedPulls(w.asked)).toBe(false);
  });

  it("binds nothing when the branch name was reused for a pull request into another base, whatever its head now", async () => {
    // The run at this commit may be that later pull request's, made against the other base's workflow file.
    const w = world({ pulls: [intoMain, { ...intoMain, number: 543, base: "next" }] });
    expect((await readCheckRuns(w.run, "gh", REPO, SHA))[0]!.workflowPath).toBeNull();
  });

  it("binds nothing for a run from a fork's branch, nor one GitHub names no head repository for", async () => {
    for (const from of ["someone/r", null]) {
      const w = world({ from });
      expect((await readCheckRuns(w.run, "gh", REPO, SHA))[0]!.workflowPath).toBeNull();
      expect(askedPulls(w.asked)).toBe(false);
    }
  });

  it("binds nothing when a pull request from the branch had its base changed", async () => {
    const w = world({ timeline: ["committed", "base_ref_changed", "merged"] });
    expect((await readCheckRuns(w.run, "gh", REPO, SHA))[0]!.workflowPath).toBeNull();
  });

  it("binds nothing when no pull request was opened from the branch, or GitHub answers for another head", async () => {
    for (const pulls of [[], [{ ...intoMain, label: "o:other" }], [{ ...intoMain, label: `someone:${BRANCH}` }]]) {
      const w = world({ pulls });
      expect((await readCheckRuns(w.run, "gh", REPO, SHA))[0]!.workflowPath).toBeNull();
    }
  });
});
