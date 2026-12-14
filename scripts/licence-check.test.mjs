import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import test from "node:test";
import { check, crates, ghosttyBundledFonts, npmPackages, permits, swiftPackages } from "./licence-check.mjs";

await test("an available licence must satisfy every obligation", () => {
  for (const value of ["MIT", "(GPL-2.0 OR Apache-2.0)", "ISC AND (BSD-3-Clause OR GPL-3.0)",
    "Apache-2.0 WITH LLVM-exception OR Apache-2.0 OR MIT"]) assert.ok(permits(value));
  for (const value of ["Apache-2.0 WITH LLVM-exception", "MIT WITH", "MIT WITH (ISC)"]) assert.equal(permits(value), false);
  for (const value of [undefined, "", "MIT OR", "MIT AND GPL-3.0", "(MIT OR ISC) AND Zlib", "MIT WITH unknown",
    "MIT OR (ISC", "BSD-like", "MIT OR OR"]) assert.equal(permits(value), false);
});

await test("review is scoped to a locked version and declaration, including nested production packages", () => {
  const rows = npmPackages({ packages: { "": {}, "node_modules/dev": { dev: true },
    "node_modules/x/node_modules/tslib": { version: "2.8.1", license: "0BSD" } } });
  assert.equal(rows.length, 1);
  check(rows);
  assert.throws(() => check([["npm:tslib@2.8.2", "0BSD"]]));
  assert.throws(() => check([["npm:tslib@2.8.1", "GPL-2.0"]]));
});

await test("walk the engine graph by id, including build dependencies, excluding unrelated workspace crates", () => {
  const packages = ["toolroll-engine", "helper", "transitive", "unrelated"].map((name, id) =>
    ({ id, name, version: "1", license: id === 1 ? "MIT/Apache-2.0" : null }));
  const nodes = [[1], [2], [], []].map((dependencies, id) => ({ id, dependencies }));
  const rows = crates({ packages, workspace_members: [0, 3], resolve: { nodes } });
  assert.equal(rows.length, 2);
  assert.throws(() => check(rows), /transitive/);
  check(rows.slice(0, 1));
});

await test("no Swift pin can declare itself approved", () => {
  const pin = { identity: "unknown", location: "fixture", state: { revision: "a".repeat(40) }, license: "MIT" };
  assert.throws(() => check(swiftPackages({ version: 3, pins: [pin] })), /unknown licence/);
  assert.throws(() => swiftPackages({ version: 2, pins: [{ ...pin, state: { branch: "main" } }] }));
});

await test("renderer pins require the reviewed revision and source together", () => {
  const lock = JSON.parse(readFileSync(new URL("../mac/Package.resolved", import.meta.url), "utf8"));
  for (const identity of ["libghostty-spm", "displaylink"]) {
    const pin = lock.pins.find(p => p.identity === identity);
    assert.ok(pin);
    const verify = candidate => check(swiftPackages({ version: lock.version, pins: [candidate] }));
    verify(pin);
    assert.throws(() => verify({ ...pin, location: "https://example.org/fork.git" }), /unknown licence/);
    assert.throws(() => verify({ ...pin, state: { ...pin.state, revision: "0".repeat(40) } }), /unknown licence/);
  }
});

await test("GhosttyKit bundled fonts require the reviewed pin and THIRD_PARTY_NOTICES entries", () => {
  const lock = JSON.parse(readFileSync(new URL("../mac/Package.resolved", import.meta.url), "utf8"));
  const notices = readFileSync(new URL("../THIRD_PARTY_NOTICES.md", import.meta.url), "utf8");
  const rows = ghosttyBundledFonts(lock, notices);
  assert.equal(rows.length, 4);
  check(rows);
  const bumped = {
    ...lock,
    pins: lock.pins.map(p => p.identity === "libghostty-spm" ? { ...p, state: { ...p.state, revision: "f".repeat(40) } } : p),
  };
  assert.throws(() => check(ghosttyBundledFonts(bumped, notices)), /ghosttykit-font:jetbrains-mono@2\.304/);
  assert.throws(() => check(ghosttyBundledFonts(lock, notices.replace("Symbols Nerd Font 3.4.0", ""))), /ghosttykit-font:symbols-nerd-font@3\.4\.0/);
});
