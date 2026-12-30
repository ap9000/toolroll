import { existsSync, realpathSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { createCliWorld } from "../test/cli-world.js";
import { EXIT, OPERATE_BOOLEAN_FLAGS, OPERATE_VALUE_FLAGS, TASK_ADD_HELP, TASK_HELP } from "./operate.js";
import { openStore } from "./store.js";

describe("task add filing contract", () => {
  const cli = createCliWorld();
  const goal = "Preserve the user's goal.\nKeep the planning choice too.";

  test.each(["--goal", "--body"])("%s saves an unapproved goal and acceptance", async flag => {
    expect(await cli.run(["task", "add", "Fix remote filing", "--id", "filed", flag, goal, "--json"])).toBe(EXIT.ok);
    const store = openStore(cli.db);
    try {
      expect(store.getScope("filed")).toMatchObject({ goal, approvedAt: null, approvedDigest: null,
        acceptance: [{ id: "c1", statement: goal, how: null, evidence: ["manual-review"] }] });
      expect(store.filedViaOf("filed")).toBe("cli");
    } finally { store.close(); }
  });

  test.each(["--plan", "--just-code"])("%s saves the planning choice, with and without a goal", async flag => {
    for (const withGoal of [false, true]) {
      const id = `filed-${withGoal}`;
      expect(await cli.run(["task", "add", "Refactor routing across the server and client", "--id", id, "--repo", cli.dir,
        flag, ...(withGoal ? ["--goal", goal] : []), "--json"]), cli.out()).toBe(EXIT.ok);
      const store = openStore(cli.db);
      try {
        expect(store.lookupRef(id)).toMatchObject({ repo: realpathSync(cli.dir), plan: flag === "--plan" ? "requested" : null });
        expect(store.getScope(id)?.goal ?? null).toBe(withGoal ? goal : null);
      } finally { store.close(); }
    }
  });

  test("a repeated key preserves the goal, plan and check choice", async () => {
    const argv = ["task", "add", "Fix filing", "--repo", cli.dir, "--id", "filed", "--goal", goal, "--plan", "--checks", "off", "--key", "once", "--communication", "isolated", "--json"];
    expect(await cli.run(argv), cli.out()).toBe(EXIT.ok);
    const first = cli.payload();
    expect(await cli.run(argv), cli.out()).toBe(EXIT.ok);
    expect(cli.payload()).toEqual(first);
    expect(first.setup).toEqual({planning:"auto",communication:"isolated"});
    expect(await cli.run(argv.map(value=>value==="isolated" ? "auto" : value))).toBe(EXIT.refused);
    expect(await cli.run(argv.map(value=>value==="isolated" ? "crew" : value))).toBe(EXIT.usage);
    const store = openStore(cli.db);
    try {
      expect(store.getScope("filed")).toMatchObject({ goal, approvedAt: null });
      expect(store.lookupRef("filed")).toMatchObject({ plan: "requested" });
      expect(first).toMatchObject({ checks: "off" });
    } finally { store.close(); }
  });

  test("work waiting on the replaced task waits on its replacement", async () => {
    expect(await cli.run(["task", "add", "Earlier task", "--id", "earlier"])).toBe(EXIT.ok);
    expect(await cli.run(["task", "add", "Later task", "--id", "later"])).toBe(EXIT.ok);
    let store = openStore(cli.db);
    try { expect(store.addEdge("later", "earlier")).toEqual({ ok: true }); } finally { store.close(); }
    expect(await cli.run(["task", "add", "Earlier, again", "--id", "again", "--replaces", "earlier"]), cli.out()).toBe(EXIT.ok);
    store = openStore(cli.db);
    try {
      expect(store.handle.prepare("SELECT blocker FROM task_edge WHERE blocked = 'later'").all()).toEqual([{ blocker: "again" }]);
    } finally { store.close(); }
  });

  test("a replacement never rewires another project's waiting work", async () => {
    expect(await cli.run(["task", "add", "Earlier task", "--id", "earlier", "--repo", cli.dir])).toBe(EXIT.ok);
    expect(await cli.run(["task", "add", "Elsewhere", "--id", "elsewhere"])).toBe(EXIT.ok);
    let store = openStore(cli.db);
    try { expect(store.addEdge("elsewhere", "earlier")).toEqual({ ok: true }); } finally { store.close(); }
    expect(await cli.run(["task", "add", "Earlier, again", "--id", "again", "--repo", cli.dir, "--replaces", "earlier"]), cli.out()).toBe(EXIT.ok);
    store = openStore(cli.db);
    try {
      expect(store.handle.prepare("SELECT blocker FROM task_edge WHERE blocked = 'elsewhere'").all()).toEqual([{ blocker: "earlier" }]);
    } finally { store.close(); }
  });

  test("replacement keeps the new goal and planning choice", async () => {
    expect(await cli.run(["task", "add", "Earlier task", "--id", "earlier"])).toBe(EXIT.ok);
    expect(await cli.run(["task", "add", "Fix filing", "--id", "filed", "--repo", cli.dir, "--replaces", "earlier", "--goal", goal, "--plan", "--json"]), cli.out()).toBe(EXIT.ok);
    const store = openStore(cli.db);
    try {
      expect(store.getTask("earlier")?.state).toBe("cancelled");
      expect(store.getScope("filed")).toMatchObject({ goal, approvedAt: null });
      expect(store.lookupRef("filed")).toMatchObject({ plan: "requested" });
    } finally { store.close(); }
  });

  test("report filing skips planning", async () => {
    expect(await cli.run(["task", "add", "Investigate filing", "--id", "filed", "--repo", cli.dir, "--goal", goal, "--plan", "--report", "--json"])).toBe(EXIT.ok);
    const store = openStore(cli.db);
    try { expect(store.lookupRef("filed")).toMatchObject({ plan: null, deliverable: "report" }); }
    finally { store.close(); }
  });

  test.each([
    ["--plna"], ["--model", "sonnet"], ["--acceptance", "Done|check"],
    ["--plan", "--just-code"], ["--goal", goal, "--body", goal],
    ["--goal"], ["--body"], ["--plan=yes"], ["--just-code=yes"],
    ["--goal", ""], ["--body", "hidden\u202etext"],
    ["--goal", goal, "--backend", "github-issues"],
  ])("refuses invalid options before filing: %j", async (...flags) => {
    expect(await cli.run(["task", "add", "Fix filing", "--id", "filed", ...flags, "--json"])).toBe(EXIT.usage);
    expect(cli.payload()).toMatchObject({ ok: false });
    if (existsSync(cli.db)) {
      const store = openStore(cli.db);
      try { expect(store.getTask("filed")).toBeNull(); } finally { store.close(); }
    }
  });

  test.each([false, true])("task add help is specific and opens no database (JSON: %j)", async json => {
    const flags = json ? ["--json"] : [];
    expect(await cli.run(["task", "add", "--help", ...flags])).toBe(EXIT.ok);
    expect(flags.includes("--json") ? cli.payload().help : cli.out()).toBe(TASK_ADD_HELP);
    expect(TASK_ADD_HELP).toContain("--goal");
    expect(TASK_ADD_HELP).toContain("--plan");
    expect(TASK_ADD_HELP).toContain("--just-code");
    expect(existsSync(cli.db)).toBe(false);
  });

  test("task help names task new, and only verbs that dispatch and flags the commands read", async () => {
    for (const argv of [["task", "--help"], ["task"]]) {
      expect(await cli.run(argv)).toBe(EXIT.ok);
      expect(cli.out(), argv.join(" ")).toBe(TASK_HELP);
    }
    const verbs = [...new Set([...TASK_HELP.matchAll(/toolroll task ([a-z-]+)/g)].map(match => match[1]!))];
    expect(verbs).toContain("new");
    const unknown = "unknown `task";
    expect(await cli.run(["task", "no-such-verb", "x", "--json"])).toBe(EXIT.usage);
    expect(cli.out()).toContain(unknown);
    for (const verb of verbs) {
      await cli.run(["task", verb, "no-such-task", "--json"]);
      expect(cli.out(), verb).not.toContain(unknown);
    }
    const flags = [...TASK_HELP.matchAll(/--([a-z][a-z-]*)/g)].map(match => match[1]!);
    for (const flag of flags) expect(OPERATE_VALUE_FLAGS.has(flag) || OPERATE_BOOLEAN_FLAGS.has(flag), `--${flag}`).toBe(true);
  });
});
