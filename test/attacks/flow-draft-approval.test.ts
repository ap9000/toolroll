import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import { mintApiToken } from "../../src/api-tokens.js";
import { advanceFlows } from "../../src/flow-engine.js";
import { writeGrokTokenFile } from "../../src/grok.js";
import { runOperate, runOperateAs, type Principal } from "../../src/operate.js";
import { at, T0, useFlowPlane } from "./flow-fixture.js";

const plane = useFlowPlane("draft-approval");

test("machine credentials cannot spend a person's live review to start a workflow or raise its limits", async () => {
  const { store, repo, dir } = plane;
  store.upsertProject(repo, "site", T0);
  const databaseFile = join(dir, "orders.db"), path = join(dir, "steps.json");
  const person = ["--as", "alex", "--token", plane.password];
  const lead = ["--as", "alex", "--token", store.mintLeadCredential("alex", "alex", T0).token];
  writeGrokTokenFile(databaseFile, store.mintGrokCredential("alex", "alex", T0).token);
  const remotes = (["api", "mcp"] as const).map(source => {
    const token = mintApiToken(), projects = source === "api" ? null : [repo];
    store.createApiToken({ id: token.id, account: "alex", name: source, secretHash: token.hash, access: "act",
      purpose: source, projects, expiresAt: "2027-06-01T00:00:00.000Z", by: "alex" }, T0);
    const principal: Principal = { kind: "person", account: "alex", generation: store.accountOf("alex")!.generation,
      scope: "act", tokenId: token.id, projects };
    return { principal, source };
  });

  async function attack(args: string[], input: unknown, now: Date) {
    const steps = JSON.stringify(input);
    writeFileSync(path, steps);
    const local = async (auth: string[], flags: readonly string[]) => {
      const said: string[] = [];
      await runOperate("flows", [...args, "--steps", path, ...auth, ...flags, "--json"],
        line => said.push(line), { databaseFile, now });
      return JSON.parse(said.join("")) as { digest: string };
    };
    const review = await local(person, []);
    expect(review).toMatchObject({ applied: false, digest: expect.any(String) });
    const digest = ["--digest", review.digest], approve = ["--yes", ...digest];
    const refusedByHandler = args[0] === "create" ? "invalid-steps" : "changed";
    for (const [flags, reason] of [
      [[], refusedByHandler], [["--yes"], refusedByHandler], [digest, "not-remote"], [approve, "not-remote"],
    ] as const) {
      for (const remote of remotes) {
        const said: string[] = [];
        await runOperateAs(["flows", ...args, "--steps", "steps", ...flags, "--json"], {
          ...remote, store, files: { steps }, write: line => said.push(line), options: { now },
        });
        expect(JSON.parse(said.join(""))).toMatchObject({ ok: false, reason });
      }
      expect(await local(["--as", "grok"], flags)).toMatchObject({ ok: false, reason: "grok-forbidden" });
      expect(await local(lead, flags)).toMatchObject({ ok: false, reason: "usage" });
    }
    expect(store.getFlow(1)?.revision).toBe(args[0] === "create" ? undefined : 1);
    return local(person, approve);
  }

  const caps = { steps: 6, parallel: 1, items: 2, rounds: 1, runs: 3, spendMicrousd: 500000, minutes: 10 };
  const draft = { preset: "refactor", caps, steps: [
    { id: "fix", title: "Fix", kind: "task", prompt: "Correct the tax amount.", agent: "claude", model: "sonnet" },
  ] };
  expect(await attack(["create", "--name", "Checkout", "--repo", repo], { goal: "Check totals.", draft }, T0))
    .toMatchObject({ applied: true, flow: 1, card: 1 });
  const paused = at(600000);
  advanceFlows(store, repo, paused);
  expect(await attack(["edit", "1"], { limits: 1, revision: 1, caps: { ...caps, minutes: 15 } }, paused))
    .toMatchObject({ applied: true, revision: 2 });
});
