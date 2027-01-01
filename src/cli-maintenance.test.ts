import { createHash } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";

import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { classifyCliInstall, installIdentity } from "./cli-freshness.js";
import { withCliLaunch } from "./cli-launch.js";
import { maintainCli, maintenancePolicy, setMaintenancePolicy } from "./cli-maintenance.js";
import { addApprover } from "./scope.js";
import { openStore, type Store } from "./store.js";

const start = Date.parse("2027-01-01T00:00:00Z"), day = 86_400_000;
let home: string, file: string, store: Store, time: number;
beforeEach(() => {
  // The identity check includes ancestor ctimes. Other applications constantly
  // create files under the system temporary directory during the async probes.
  mkdirSync("evidence", { recursive: true });
  home = realpathSync(mkdtempSync(join("evidence", "toolroll-maint-")));
  file = join(home, "orders.db");
  store = openStore(file);
  time = start;
  if (!addApprover(store, "alex", new Date(time)).ok) throw Error("operator");
  store.handle.prepare("INSERT OR REPLACE INTO model_watch (id,enabled) VALUES (1,1)").run();
});
afterEach(() => { store.close(); rmSync(home, { recursive: true, force: true }); });

function setup(body = "echo 'codex-cli 1.1.0'") {
  const host = { home, path: join(home, ".local/bin"), clock: () => time };
  const before = "1.0.0", target = "1.1.0";
  const bin = (v: string) => join(home, ".codex/packages/standalone", v, "bin/codex");
  const launcher = join(host.path, "codex"), staged = bin(target);
  for (const path of [launcher, bin(before), staged]) mkdirSync(dirname(path), { recursive: true });
  writeFileSync(bin(before), "#!/bin/sh\necho 'codex-cli 1.0.0'\n", { mode: 0o700 });
  writeFileSync(staged, "#!/bin/sh\n" + body + "\n", { mode: 0o700 });
  symlinkSync(bin(before), launcher);
  const install = classifyCliInstall("codex", launcher, before, home, true);
  const digest = createHash("sha256").update(readFileSync(staged)).digest("hex");
  store.handle.prepare("INSERT OR REPLACE INTO runtime_check(tool,installed,latest,checked_at) VALUES('codex',?,?,?)")
    .run(before, target, new Date(time).toISOString());
  const proof = { actor: "alex", method: "password-now", generation: store.accountOf("alex")!.generation };
  const approve = () => setMaintenancePolicy(store, "codex", "auto-when-idle", proof, new Date(time), target, digest, host);
  const run = (latest = target) => maintainCli(store, "codex", { installed: before, latest, install }, host);
  return { proof, approve, run, install, launcher, staged, ledger: join(home, "cli-maintenance/codex.json") };
}

test("remind by default, operator-only opt-in, signed private ledger and unsafe installation refusal", async () => {
  const { run, proof, ledger, install, approve } = setup();
  expect(maintenancePolicy(store, "codex")).toBe("remind");
  expect(await run()).toBeNull();
  for (const bad of [{ method: "lead-token" }, { generation: -1 }, { actor: "unknown" }]) {
    expect(() => setMaintenancePolicy(store, "codex", "off", { ...proof, ...bad }, new Date(time))).toThrow();
  }
  setMaintenancePolicy(store, "codex", "off", proof, new Date(time));
  expect(maintenancePolicy(store, "codex")).toBe("off");
  expect(lstatSync(dirname(ledger)).mode & 0o777).toBe(0o700);
  expect(lstatSync(ledger).mode & 0o777).toBe(0o600);
  chmodSync(dirname(install.real), 0o777);
  expect(installIdentity(install)).toBeNull();
  expect(approve).toThrow();
  writeFileSync(ledger, readFileSync(ledger, "utf8").replace('"off"', '"auto-when-idle"'));
  expect(() => maintenancePolicy(store, "codex")).toThrow(/verify/);
});

test.runIf(process.platform === "darwin")("a Codex reservation waits for Codex, admits Claude and releases after verification", async () => {
  const { approve, run, launcher, staged, ledger } = setup();
  approve();
  time += day - 1;
  expect(await run()).toBeNull();
  time++;
  const results: string[] = [];
  const update = run().then(row => { results.push("updated"); return row; });
  expect(JSON.parse(readFileSync(ledger, "utf8")).value.history.at(-1)?.result).toBe("pending");
  const waiting = withCliLaunch(file, "codex", async () => results.push("codex"));
  await withCliLaunch(file, "claude", async () => results.push("claude"));
  expect(await run()).toBeNull();
  const outcome = await update;
  expect(outcome, outcome?.reason ?? undefined).toMatchObject({ result: "ok", before: "1.0.0", after: "1.1.0", rollback: ["/bin/ln", "-sfn", expect.any(String), launcher] });
  await waiting;
  expect(results).toEqual(["claude", "updated", "codex"]);
  expect(realpathSync(launcher)).toBe(staged);
});

test.runIf(process.platform === "darwin")("failed probes, interrupted reservations and cooldown survive restart", async () => {
  const { run, approve, ledger } = setup("echo 'codex-cli 1.0.1'");
  approve();
  time += day;
  const failed = run();
  const pending = readFileSync(ledger);
  expect(await failed).toMatchObject({ result: "failed" });
  store.close();
  store = openStore(file);
  time += day - 1;
  expect(await run()).toBeNull();
  time++;
  expect(await run()).toMatchObject({ result: "failed" });
  time += day;
  expect(await run()).toBeNull();
  writeFileSync(ledger, pending);
  expect(await run()).toMatchObject({ result: "interrupted" });
  expect(await run()).toBeNull();
});

test.runIf(process.platform === "darwin")("changed target, replacement bytes and split interactive prompts cannot switch the launcher", async () => {
  const { run, approve, install, launcher, staged } = setup("printf 'Proceed'; printf '?'; while :; do :; done");
  approve();
  time += day;
  expect(await run("1.2.0")).toBeNull();
  expect(await run()).toBeNull();
  time += day;
  expect(await run()).toMatchObject({ result: "failed" });
  time += day;
  writeFileSync(staged, "#!/bin/sh\necho 1.1.0");
  expect(await run()).toMatchObject({ result: "failed" });
  expect(realpathSync(launcher)).toBe(install.real);
});
