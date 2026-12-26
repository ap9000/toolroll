// No process, fetch, timers or loader in the target context. Only the terminal
// filter needs a dependency. Refuse new imports until reviewed here.
import assert from "node:assert/strict";
import { readFileSync, realpathSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { StringDecoder } from "node:string_decoder";
import { fileURLToPath } from "node:url";
import { createContext, SourceTextModule, SyntheticModule } from "node:vm";
import { parentPort, workerData } from "node:worker_threads";

const { seed, index, progress } = workerData;
const context = createContext({ Buffer }, { codeGeneration: { strings: false, wasm: false } });
async function load(name) {
  const file = fileURLToPath(new URL(`../src/${name}.ts`, import.meta.url));
  if (realpathSync(file) !== file) throw new Error(`Refusing linked source: ${name}`);
  const source = stripTypeScriptTypes(readFileSync(file, "utf8"), { mode: "transform" });
  const mod = new SourceTextModule(source, { context, identifier: name });
  await mod.link(id => {
    if (id !== "node:string_decoder") throw new Error(`Unexpected dependency: ${id}`);
    return new SyntheticModule(["StringDecoder"], function () { this.setExport("StringDecoder", StringDecoder); }, { context });
  });
  await mod.evaluate();
  return mod.namespace;
}
const keys = await load("chat-v2/keys");
const { TerminalSafetyFilter } = await load("terminal-safety");
const { CheckProgressTracker, parseCheckProgressSnapshot } = await load("check-progress");

// Each index starts its own random stream. Replaying a late case costs one case.
function generate(i) {
  let state = (seed + Math.imul(i, 0x9e3779b9)) >>> 0;
  function random(n) {
    // Mulberry32
    let t = state = (state + 0x6d2b79f5) >>> 0;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return Math.floor(((t ^ (t >>> 14)) >>> 0) / 2 ** 32 * n);
  }
  const pick = list => list[random(list.length)];
  const many = (n, one) => Array.from({ length: random(n) + 1 }, one);
  const text = many(20, () => pick("ab09-:/._ \n\x00é")).join("");
  if (i % 3 === 0) {
    const digits = many(18, () => random(10)).join("");
    return pick(["lead:", "team:", "task:", "direct:", "project:/", "lm:", "upd:1:", ""]) + pick([digits, text]);
  }
  if (i % 3 === 1) {
    return many(24, () => pick([random(256), 0x1b, 0x5b, 0x5d, 0x07, 0xc2, 0x9b, 0x9d, 0x5c, 0x31, 0x6d]));
  }
  return many(10, () => [pick(["stdout", "stderr"]), pick([
    text, `Test Files ${random(99)} passed\n`, `[app] ${random(12)}/10\n`,
    `[flows] ${pick(["PASS", "FAIL", "SKIP"])} ${text}\n`, "[app] 2 passed, 0 failed\n",
  ])]);
}

function chat(input) {
  const thread = keys.parseThreadKey(input);
  if (thread) assert.equal(keys.threadKeyText(thread), input);
  const message = keys.parseMessageKey(input);
  if (message) for (const value of Object.values(message)) {
    if (typeof value === "number") assert.ok(Number.isSafeInteger(value));
  }
}

function terminal(input) {
  const filter = chunks => {
    const instance = new TerminalSafetyFilter();
    return chunks.map(chunk => instance.write(Buffer.from(chunk))).join("") + instance.finish();
  };
  const whole = filter([input]);
  assert.equal(filter(input.map(byte => [byte])), whole);
  assert.equal(filter([whole]), whole);
}

function checks(input) {
  const track = split => {
    const snapshots = [];
    const tracker = new CheckProgressTracker(snapshot => {
      const json = JSON.stringify(snapshot);
      assert.equal(JSON.stringify(parseCheckProgressSnapshot(json)), json);
      snapshots.push(json);
    });
    for (const [stream, text] of input) {
      if (split) for (const char of text) tracker.feed(char, stream);
      else tracker.feed(text, stream);
    }
    tracker.finish();
    return snapshots;
  };
  assert.deepEqual(track(true), track(false));
}

const targets = [chat, terminal, checks];
const failed = new Set();
for (let i = index ?? 0; performance.now() < Atomics.load(progress, 1); i++) {
  const target = targets[i % targets.length];
  if (failed.has(target)) continue;
  const input = generate(i);
  try {
    target(input);
  } catch (error) {
    parentPort.postMessage({ index: i, target: target.name, input, error: String(error).slice(0, 200) });
    failed.add(target);
  }
  Atomics.add(progress, 0, 1);
  if (index !== undefined || failed.size === targets.length) break;
}
