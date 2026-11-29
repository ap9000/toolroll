import { describe, expect, it } from "vitest";
import { readCheckRuns } from "./release-adapters.js";

// readCheckRuns binds a pull_request run's workflow file only for a pull request into main that was never retargeted:
// these drive it with GitHub's real answer shapes.
const REPO = "o/r", SHA = "a".repeat(40), BRANCH = "release-9.9.9";
const API = `https://api.github.com/repos/${REPO}`;

type Pull = { number: number; state: string; merged: boolean; base: string; baseRepo: string; head: string; headRepo: string; headSha: string };
function world(options: { prs?: { number: number; repo: string }[]; bases?: string[]; timeline?: string[]; events?: string[]; eventsFail?: true;
  /** The branch's pull requests ever (GitHub's pulls?state=all&head=), and the run's repository and head repository. */
  pulls?: Pull[] | "unreadable"; runRepo?: string; headRepo?: string } = {}) {
  const asked: string[] = [];
  const run = async (_command: string, args: readonly string[]) => {
    const path = args[4]!;
    asked.push(path);
    const line = (value: unknown) => JSON.stringify(value);
    if (path.startsWith(`repos/${REPO}/commits/${SHA}/check-runs`))
      return { code: 0, stderr: "", stdout: line({ id: 1, name: "node 22 · ubuntu-latest", status: "completed", conclusion: "success", app: "github-actions", suite: 10, head: SHA }) };
    if (path.startsWith(`repos/${REPO}/actions/runs?head_sha=${SHA}`))
      return { code: 0, stderr: "", stdout: line({ run: 99, suite: 10, workflow: 5, path: ".github/workflows/ci.yml", head: SHA, event: "pull_request", branch: BRANCH, repo: options.runRepo ?? REPO, headRepo: options.headRepo ?? REPO, bases: options.bases ?? ["main"], prs: options.prs ?? [{ number: 7, repo: API }] }) };
    if (path.startsWith(`repos/${REPO}/pulls?state=all&head=${encodeURIComponent(`o:${BRANCH}`)}`))
      return options.pulls === undefined || options.pulls === "unreadable" ? { code: 1, stderr: "HTTP 502", stdout: "" } : { code: 0, stderr: "", stdout: options.pulls.map(line).join("\n") };
    if (path.startsWith(`repos/${REPO}/issues/7/timeline`)) return { code: 0, stderr: "", stdout: (options.timeline ?? ["committed", "merged"]).join("\n") };
    if (path.startsWith(`repos/${REPO}/issues/7/events`))
      return options.eventsFail === true ? { code: 1, stderr: "HTTP 502", stdout: "" } : { code: 0, stderr: "", stdout: (options.events ?? ["merged", "closed", "head_ref_deleted"]).join("\n") };
    return { code: 1, stderr: `unexpected ${path}`, stdout: "" };
  };
  return { run, asked };
}

const pathOf = async (w: ReturnType<typeof world>) => (await readCheckRuns(w.run, "gh", REPO, SHA))[0]!.workflowPath;

describe("readCheckRuns: a pull request run counts only into main, never retargeted", () => {
  it("binds the workflow of a run on a pull request into main whose timeline and events show no retarget", async () => {
    const w = world();
    expect(await pathOf(w)).toBe(".github/workflows/ci.yml");
    expect(w.asked.some(path => path.startsWith(`repos/${REPO}/issues/7/events`))).toBe(true);
  });

  it("binds nothing when only the issue events show the base changed (the timeline doesn't carry it)", async () => {
    expect(await pathOf(world({ events: ["base_ref_changed", "merged"] }))).toBeNull();
  });

  it("binds nothing when GitHub moved the base itself after the old base merged into main", async () => {
    for (const event of ["automatic_base_change_succeeded", "automatic_base_change_failed"])
      expect(await pathOf(world({ events: [event, "merged"] }))).toBeNull();
  });

  it("binds nothing when the timeline shows the base changed, or the events can't be read", async () => {
    expect(await pathOf(world({ timeline: ["base_ref_changed"] }))).toBeNull();
    expect(await pathOf(world({ eventsFail: true }))).toBeNull();
  });

  it("binds nothing for a run GitHub no longer links to a pull request when its branch's pull requests can't be read", async () => {
    expect(await pathOf(world({ prs: [], bases: [] }))).toBeNull();
  });
});

describe("readCheckRuns: a run whose binding GitHub emptied after the merge (scripts/release-proof.mjs onlyPullFrom)", () => {
  const only: Pull = { number: 7, state: "closed", merged: true, base: "main", baseRepo: REPO, head: BRANCH, headRepo: REPO, headSha: SHA };
  const emptied = (extra: Parameters<typeof world>[0]) => world({ prs: [], bases: [], pulls: [only], ...extra });

  it("binds it when its branch's one pull request ever, from this repository, merged into main at exactly this head, never retargeted", async () => {
    expect(await pathOf(emptied({}))).toBe(".github/workflows/ci.yml");
    expect((await readCheckRuns(emptied({}).run, "gh", REPO, SHA))[0]).toMatchObject({ workflowRun: 99 });
  });

  it("binds nothing for several pull requests, another base, a fork's, a retarget, or a run from another repository", async () => {
    expect(await pathOf(emptied({ pulls: [only, { ...only, number: 8 }] }))).toBeNull();
    expect(await pathOf(emptied({ pulls: [{ ...only, base: "next" }] }))).toBeNull();
    expect(await pathOf(emptied({ pulls: [{ ...only, headRepo: "fork/r" }] }))).toBeNull();
    expect(await pathOf(emptied({ events: ["base_ref_changed"] }))).toBeNull();
    expect(await pathOf(emptied({ headRepo: "fork/r" }))).toBeNull();
    expect(await pathOf(emptied({ runRepo: "other/r" }))).toBeNull();
    expect(await pathOf(emptied({ pulls: "unreadable" }))).toBeNull();
  });

  it("binds nothing unless GitHub's own record of that pull request ties it to this run: merged, at this head", async () => {
    // The branch reused (or moved) since: its one pull request's head is another commit.
    expect(await pathOf(emptied({ pulls: [{ ...only, headSha: "b".repeat(40) }] }))).toBeNull();
    // Closed without merging, or still open: not the merged pull request whose binding GitHub emptied.
    expect(await pathOf(emptied({ pulls: [{ ...only, merged: false }] }))).toBeNull();
    expect(await pathOf(emptied({ pulls: [{ ...only, state: "open", merged: false }] }))).toBeNull();
    // A record missing its head or merge state is no proof.
    const { headSha: _sha, merged: _merged, ...partial } = only;
    expect(await pathOf(emptied({ pulls: [partial as Pull] }))).toBeNull();
  });
});
