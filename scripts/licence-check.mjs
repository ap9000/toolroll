#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const read = file => JSON.parse(readFileSync(resolve(root, file), "utf8"));
const allowed = new Set(["MIT", "Apache-2.0", "BSD", "BSD-2-Clause", "BSD-3-Clause", "ISC"]);

// Exact package, release and declaration only. Review changes alongside the lockfile.
const exceptions = new Map([
  // The installed notices grant use and redistribution without attribution.
  ["npm:nodemailer@10.3.1", "MIT-0"],
  ["npm:tslib@2.8.1", "0BSD"],
  // Permissive, no attribution in binaries required beyond the notice; common across the Rust ecosystem.
  ["cargo:foldhash@0.2.0", "Zlib"],
  ["cargo:unicode-ident@1.0.27", "(MIT OR Apache-2.0) AND Unicode-3.0"],
]);

// SwiftPM records no licence. Match the reviewed source AND commit, including transitive pins.
// A new row also needs its notice in THIRD_PARTY_NOTICES.md.
const swiftLicences = new Map([
  [JSON.stringify(["swift:displaylink@41bea2661e04bebcb1c4f15fc0b6197850100fdd", "https://github.com/Lakr233/DisplayLink.git"]), "MIT"],
  [JSON.stringify(["swift:libghostty-spm@54ceb7386c124b215b90793d21d7157bfac7e797", "https://github.com/Lakr233/libghostty-spm.git"]), "MIT"],
  [JSON.stringify(["swift:axorcist@192906f44700948e29c3568d32c685c19516d190", "https://github.com/openclaw/AXorcist.git"]), "MIT"],
  [JSON.stringify(["swift:commander@e8572b84fae01c250d2d54396825a1adf052cb51", "https://github.com/steipete/Commander.git"]), "MIT"],
  [JSON.stringify(["swift:swift-log@c7413d967b97aae67c46452bf7645bdb7b200e8e", "https://github.com/apple/swift-log.git"]), "Apache-2.0"],
  [JSON.stringify(["swift:swiftterm@222bb3b8dfeeb64ebc37873f5564e5fd241fcbb5", "https://github.com/migueldeicaza/SwiftTerm.git"]), "MIT"],
  [JSON.stringify(["swift:swift-argument-parser@6a52f3251125d74daf04fcbd5e6f08a75d074382", "https://github.com/apple/swift-argument-parser"]), "Apache-2.0"],
]);

export function permits(expression) {
  if (typeof expression !== "string") return false;
  const tokens = expression.match(/[()]|[^\s()]+/g) ?? [];
  let i = 0;
  function atom() {
    const token = tokens[i++];
    if (token === "(") {
      const value = choice();
      if (tokens[i++] !== ")") throw Error();
      return value;
    }
    if (!/^[A-Za-z0-9][.A-Za-z0-9+-]*$/.test(token ?? "") || ["AND", "OR", "WITH"].includes(token)) throw Error();
    // A licence WITH an exception is its own term; none is reviewed yet, so it never counts as permitted.
    if (tokens[i] === "WITH") {
      i++;
      if (!/^[A-Za-z0-9][.A-Za-z0-9+-]*$/.test(tokens[i++] ?? "")) throw Error();
      return false;
    }
    return allowed.has(token);
  }
  function group() {
    let value = atom();
    while (tokens[i] === "AND") { i++; value = atom() && value; }
    return value;
  }
  function choice() {
    let value = group();
    while (tokens[i] === "OR") { i++; value = group() || value; }
    return value;
  }
  try { return choice() && i === tokens.length; } catch { return false; }
}

export function npmPackages(lock) {
  if (!lock.packages?.[""]) throw Error("Missing npm lock data");
  return Object.entries(lock.packages).filter(([path, p]) => path && !p.dev).map(([path, p]) =>
    [`npm:${p.name ?? path.split("node_modules/").at(-1)}@${p.version}`, p.license]);
}

export function crates(metadata) {
  const packages = new Map(metadata.packages.map(p => [p.id, p]));
  const graph = new Map(metadata.resolve.nodes.map(n => [n.id, n.dependencies]));
  const engine = metadata.packages.find(p => p.name === "toolroll-engine" && metadata.workspace_members.includes(p.id));
  if (!engine || !graph.get(engine.id)?.length) throw Error("Missing engine dependency graph");
  const seen = new Set([engine.id]), rows = [];
  for (const id of seen) {
    const p = packages.get(id);
    for (const dependency of graph.get(id)) seen.add(dependency);
    if (id === engine.id) continue;
    // Cargo also accepts the historical slash spelling of a dual licence.
    const licence = p.license?.replace(/^([\w.-]+)\/([\w.-]+)$/, "$1 OR $2");
    rows.push([`cargo:${p.name}@${p.version}`, licence]);
  }
  return rows;
}

export function swiftPackages(lock) {
  if (![2, 3].includes(lock.version) || !Array.isArray(lock.pins)) throw Error("Invalid SwiftPM lock");
  return lock.pins.map(({ identity, location, state }) => {
    if (!identity || !location || !/^[a-f0-9]{40}$/.test(state.revision)) throw Error("Unpinned Swift dependency");
    const key = `swift:${identity}@${state.revision}`;
    return [key, swiftLicences.get(JSON.stringify([key, location]))];
  });
}

export function check(rows) {
  const refused = rows.filter(([key, licence]) => !permits(licence) &&
    !(exceptions.has(key) && exceptions.get(key) === licence));
  if (refused.length) throw Error(refused.map(([key, licence]) =>
    `${key} requires review (${licence || "unknown licence"})`).join("\n"));
}

function main() {
  const npm = npmPackages(read("package-lock.json"));
  const swift = swiftPackages(read("mac/Package.resolved"));
  const companion = "ios/ToolrollCompanion.xcodeproj/project.xcworkspace/xcshareddata/swiftpm/Package.resolved";
  if (existsSync(resolve(root, companion))) swift.push(...swiftPackages(read(companion)));
  check([...npm, ...swift]);
  console.log(`Checked ${npm.length} production npm packages and ${swift.length} SwiftPM pins.`);
  const cargo = crates(JSON.parse(execFileSync("cargo", ["metadata", "--locked", "--format-version", "1"], {
    cwd: resolve(root, "tui"), encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "inherit"],
  })));
  check(cargo);
  console.log(`Checked ${cargo.length} engine crates.`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { main(); } catch (error) { console.error(error.message); process.exitCode = 1; }
}
