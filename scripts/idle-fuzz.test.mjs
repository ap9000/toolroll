import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { eligible, run, saveCase } from "./idle-fuzz.mjs";

function workspace(t) {
  const base = new URL("../evidence/", import.meta.url);
  mkdirSync(base, { recursive: true });
  assert.equal(realpathSync(base), fileURLToPath(base).slice(0, -1));
  const dir = mkdtempSync(new URL("idle-test-", base));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

void test("only a positive AC reading and five idle minutes admit work", () => {
  const ac = "Now drawing from 'AC Power'\n -InternalBattery-0";
  const idle = '  |   "HIDIdleTime" = 300000000000\n';
  assert.equal(eligible(idle, ac), true);
  for (const hid of ["", idle + idle, idle.replace("300000000000", "299999999999"), idle.trim() + "oops"]) {
    assert.equal(eligible(hid, ac), false);
  }
  for (const power of ["", "Now drawing from 'Battery Power'\n AC Power", "Now drawing from 'UPS Power'"]) {
    assert.equal(eligible(idle, power), false);
  }
});

void test("idle journey: wait, run real cases, interrupt on return, replay one case", async t => {
  const dir = workspace(t);
  const options = { dir, seed: 1597, seconds: 10 };
  let first = true, lastIdle;
  const result = await run(options, count => {
    if (first) {
      first = false;
      return false;
    }
    if (count > 0) return false;
    lastIdle = performance.now();
    return true;
  });
  assert.equal(result.reason, "activity");
  assert.ok(result.count > 0);
  assert.ok(performance.now() - lastIdle < 1000);
  const saved = readdirSync(dir);
  assert.equal(saved.length, result.failures);
  const read = name => JSON.parse(readFileSync(join(dir, name), "utf8"));
  const firstCase = saved.length ? read(saved[0]) : null;
  const replay = await run({ ...options, index: firstCase?.index ?? 0 }, () => true);
  assert.equal(replay.count, 1);
  assert.equal(replay.failures, firstCase ? 1 : 0);
  if (firstCase) assert.deepEqual(read(`case-${saved.length}.json`), firstCase);
});

void test("time and probe failures stop even before admission", async t => {
  const options = { dir: workspace(t), seed: 0, seconds: 0.05 };
  const result = await run(options, () => false);
  assert.equal(result.count, 0);
  assert.equal(result.reason, "budget");
  await assert.rejects(run(options, () => { throw new Error("unavailable"); }), /unavailable/);
});

void test("cases stay within 64 KiB across runs and never overwrite a link", t => {
  const dir = workspace(t);
  assert.throws(() => saveCase(dir, { input: "é".repeat(2100) }), /budget/);
  const saved = saveCase(dir, { seed: 9, index: 2 });
  const original = readFileSync(saved, "utf8");
  symlinkSync(saved, join(dir, "case-1.json"));
  for (let i = 2; i < 16; i++) saveCase(dir, { seed: i, index: 0 });
  assert.throws(() => saveCase(dir, { seed: 0, index: 1 }), /budget/);
  assert.equal(readFileSync(saved, "utf8"), original);
  assert.equal(readdirSync(dir).length, 16);
  assert.ok(readdirSync(dir).every(name => readFileSync(join(dir, name)).length <= 4096));
});
