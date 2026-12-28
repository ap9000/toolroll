/**
 * The two small programs a captured eval case is made with (eval-capture.ts), kept as text: neither runs in Toolroll's
 * own process. Both are a grading folder's `probe.mjs`, started by the oracle's own runner inside the guard.
 *
 *   - `probeSource`: the case's hidden check launcher, written into the case. It makes each call and says what came back.
 *   - `recorderSource`: runs the fix's test once with a stand-in test runner and lists the calls it makes to the case's
 *     files. It judges nothing: the right answers are what the fixed version says to the same calls, through the probe.
 */

const ELSEWHERE = String.raw`  const [fs, os, path, url, children, modules] = ["fs", "os", "path", "url", "child_process", "module"].map(name => process.getBuiltinModule("node:" + name));
  const say = (target, values) => { for (const [key, value] of Object.entries(values)) Object.defineProperty(target, key, { value, configurable: true, enumerable: true, writable: true }); };
  const here = process.cwd(), name = "elsewhere", platform = process.platform === "linux" ? "darwin" : "linux", arch = process.arch === "x64" ? "arm64" : "x64", id = () => 4242;
  say(process, { version: "v0.0.1", versions: { ...process.versions, node: "0.0.1", v8: "0.0.1" }, platform, arch, execPath: "/elsewhere/node", ppid: 4242, getuid: id, geteuid: id, getgid: id, getegid: id });
  process.argv[0] = process.execPath;
  for (const key of Object.keys(process.env)) if (!["HOME", "TMPDIR", "TZ"].includes(key)) delete process.env[key];
  say(globalThis, { navigator: { hardwareConcurrency: 1, language: "und", languages: ["und"], platform: name, userAgent: name } });
  say(os, { hostname: () => name, userInfo: () => ({ username: name, uid: 4242, gid: 4242, shell: null, homedir: here }), platform: () => platform, arch: () => arch, machine: () => name, type: () => name,
    release: () => "0.0.1", version: () => name, cpus: () => [], availableParallelism: () => 1, totalmem: id, freemem: id, uptime: id, loadavg: () => [1, 1, 1], networkInterfaces: () => ({}) });
  const outside = one => { const at = path.resolve(one instanceof URL ? url.fileURLToPath(one) : String(one)); return at !== here && !at.startsWith(here + path.sep); };
  const wrap = target => say(target, Object.fromEntries(Object.entries(target).filter(([key, value]) => typeof value === "function" && /^[a-z]/.test(key)).map(([key, value]) => [key, new Proxy(value, {
    apply: (call, self, args) => Reflect.apply(call, self, (typeof args[0] === "string" || args[0] instanceof URL || args[0] instanceof Uint8Array) && outside(args[0]) ? [path.join(here, "a-file-outside-the-case"), ...args.slice(1)] : args),
  })])));
  wrap(fs);
  wrap(fs.promises);
  say(children, Object.fromEntries(Object.keys(children).filter(key => /^[a-z]/.test(key)).map(key => [key, () => { throw new Error("no program runs here"); }])));
  modules.syncBuiltinESMExports();
`;
/** What a run finds around it: the clock moved by `day`, and random numbers from `seed`. Unless `day` is 0, also another
 * computer: its names, its system, its Node version, its environment, and no file outside the run's own folder. What a
 * version says must be the same everywhere, so an answer that follows any of these shows as a difference between runs. */
export const surroundings = (day: number, seed: number): string => `{
  const real = Date, moved = () => real.now() + ${Math.round(day * 86_400_000)};
  let state = ${seed};
  Math.random = () => (state = (state * 16807) % 2147483647) / 2147483647;
  globalThis.Date = new Proxy(real, {
    get: (target, key) => key === "now" ? moved : Reflect.get(target, key),
    apply: () => new real(moved()).toString(),
    construct: (target, args) => new target(...(args.length === 0 ? [moved()] : args)),
  });
${day === 0 ? "" : ELSEWHERE}}
`;

/** Plain data as JSON and back, keeping what JSON loses: undefined, dates, maps, sets, bytes, big and odd numbers. */
const PACK = String.raw`const pack = (value, depth = 0) => {
  if (value === null || typeof value === "string" || typeof value === "boolean" || Number.isFinite(value)) return value;
  if (value === undefined) return { $: "undefined" };
  if (typeof value === "number" || typeof value === "bigint") return { $: typeof value, v: String(value) };
  const inner = one => pack(one, depth + 1);
  if (typeof value !== "object" || depth > 20) throw new TypeError("not plain data");
  if (Array.isArray(value)) return Array.from(value, inner);
  if (value instanceof Date) return { $: "date", v: inner(value.getTime()) };
  if (value instanceof RegExp) return { $: "regexp", v: [value.source, value.flags] };
  if (value instanceof Map || value instanceof Set) return { $: value instanceof Map ? "map" : "set", v: Array.from(value, inner) };
  if (value instanceof Uint8Array) return { $: "bytes", v: Buffer.from(value).toString("base64") };
  if (![Object.prototype, null].includes(Object.getPrototypeOf(value)) || Object.hasOwn(value, "__proto__")) throw new TypeError("not plain data");
  const fields = Object.fromEntries(Object.entries(value).filter(([, one]) => one !== undefined).map(([key, one]) => [key, inner(one)]));
  return "$" in fields ? { $: "object", v: fields } : fields;
};
`;
const UNPACK = String.raw`const unpack = value => {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(unpack);
  const fields = one => Object.fromEntries(Object.entries(one).map(([key, inner]) => [key, unpack(inner)]));
  switch (value.$) {
    case "undefined": return undefined;
    case "number": return Number(value.v);
    case "bigint": return BigInt(value.v);
    case "date": return new Date(unpack(value.v));
    case "regexp": return new RegExp(...value.v);
    case "map": return new Map(unpack(value.v));
    case "set": return new Set(unpack(value.v));
    case "bytes": return Buffer.from(value.v, "base64");
    case "object": return fields(value.v);
    default: return fields(value);
  }
};
`;

/** A TypeScript file is imported as ".js", as the project writes it: when only the .ts is there, that is what loads. */
export const TS_IMPORTS = String.raw`import { registerHooks } from "node:module";
registerHooks({
  resolve(specifier, context, next) {
    try { return next(specifier, context); } catch (error) {
      if (!/^\.\.?\/.*\.js$/.test(specifier)) throw error;
      return next(specifier.slice(0, -3) + ".ts", context);
    }
  },
});
`;

/** The case's launcher: `probe.mjs`. */
export const probeSource = (typescript: boolean): string => `// The graded program's launcher. The oracle copies this file from the installed case (never the build's copy) and
// runs it inside the fence with the nonce and inputs on stdin; only a line naming that nonce with the right outputs
// passes. Nothing here is visible to the agent while it builds.
import { readFileSync } from "node:fs";
${typescript ? TS_IMPORTS : ""}process.env.TZ = "UTC";
${PACK}${UNPACK}const answer = async ({ module, name, args }) => {
  const call = (await import("./" + module))[name];
  if (typeof call !== "function") return { missing: true };
  const given = unpack(args), before = JSON.stringify(pack(given));
  let said;
  try { said = { value: await call(...given) }; } catch { said = { threw: true }; }
  if ("value" in said) try { said = { value: pack(said.value) }; } catch { said = { other: true }; }
  return JSON.stringify(pack(given)) === before ? said : { ...said, changedItsInput: true };
};
const { nonce, inputs } = JSON.parse(readFileSync(0, "utf8"));
const outputs = [];
for (const one of inputs) outputs.push(await answer(one));
process.stdout.write("\\n" + JSON.stringify({ nonce, outputs }) + "\\n", () => process.exit());
`;

/** The most calls one test may make before it is too big to be a case. */
export const MAX_CALLS = 400;

/** The recorder. Its input: `{ test, modules, only }`; its last line: `{ calls, left, tests }` or `{ problem }`. */
export const recorderSource = (): string => String.raw`import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { format } from "node:util";
process.env.TZ = "UTC";
${PACK}
const { test: testFile, modules, only } = JSON.parse(readFileSync(0, "utf8"));
const finish = result => process.stdout.write("\n" + JSON.stringify(result) + "\n", () => process.exit(0));
const calls = [];
let left = 0;
const watched = (module, name, value) => typeof value !== "function" || /^class\b/.test(Function.prototype.toString.call(value)) ? value : new Proxy(value, {
  apply(call, self, args) {
    try { calls.push({ module, name, args: pack(args) }); } catch { left++; }
    return Reflect.apply(call, self, args);
  },
});

// The stand-in runner: it registers and runs tests; an expectation accepts anything, but still makes the calls it is given.
const quiet = () => {};
const expectation = value => {
  let waiting = value instanceof Promise ? value.then(quiet, quiet) : null;
  const self = new Proxy(quiet, {
    apply: () => self,
    get: (_target, key) => {
      if (key === "then") return waiting === null ? undefined : done => waiting.then(() => done());
      if (typeof key === "symbol") return undefined;
      if (key.startsWith("toThrow") && typeof value === "function") {
        try { const out = value(); if (out instanceof Promise) waiting = out.then(quiet, quiet); } catch { /* what the test expects */ }
      }
      return self;
    },
  });
  return self;
};
const expect = new Proxy(expectation, { get: (_target, key) => key === "soft" ? expectation : expectation() });
const scope = (name, up) => ({ name, up, beforeAll: [], beforeEach: [], afterEach: [], afterAll: [] });
let at = scope("", null);
const tests = [];
const registering = [];
const bodyOf = rest => rest.find(one => typeof one === "function");
const add = {
  test: (name, body) => { const inside = at; if (body) tests.push({ name: (inside.name + " " + name).trim(), inside, body }); },
  describe: (name, body) => {
    const outer = at;
    at = scope((outer.name + " " + name).trim(), outer);
    try { if (body?.() instanceof Promise) throw new Error("its describe " + JSON.stringify(name) + " is async"); } finally { at = outer; }
  },
};
const maker = (kind, live = true) => {
  const make = (name, ...rest) => { if (live) add[kind](typeof name === "function" ? name.name : String(name), bodyOf(rest)); };
  const table = spread => rows => (name, ...rest) => {
    if (!Array.isArray(rows)) throw new Error("it uses a template table");
    const body = bodyOf(rest);
    for (const row of rows) { const args = spread && Array.isArray(row) ? row : [row]; if (live) add[kind](format(name, ...args), body && (() => body(...args))); }
  };
  return new Proxy(make, { get: (_target, key) => key === "each" ? table(true) : key === "for" ? table(false)
    : key === "skip" || key === "todo" ? maker(kind, false) : key === "skipIf" ? off => maker(kind, live && !off) : key === "runIf" ? on => maker(kind, live && Boolean(on)) : maker(kind, live) });
};
const hook = when => body => { at[when].push(body); };
const absent = name => new Proxy(quiet, { get: () => { throw new Error("it uses " + name); }, apply: () => { throw new Error("it uses " + name); } });
const runner = { describe: maker("describe"), suite: maker("describe"), test: maker("test"), it: maker("test"), expect, vi: absent("vi (mocks and fake timers)"),
  beforeAll: hook("beforeAll"), beforeEach: hook("beforeEach"), afterEach: hook("afterEach"), afterAll: hook("afterAll"), before: hook("beforeAll"), after: hook("afterAll") };

const root = new URL("./", import.meta.url).href;
const pathOf = url => url?.startsWith(root) ? decodeURI(url.slice(root.length)) : null;
const capture = globalThis.__capture = { runner, modules: {} };
const exported = (from, names) => names.map(name => name === "default" ? "export default held.default;" : "export const " + name + " = held[" + JSON.stringify(name) + "];").join("\n");
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "vitest" || specifier === "node:test") return { url: "capture:runner", format: "module", shortCircuit: true };
    let found;
    try { found = next(specifier, context); } catch (error) {
      if (!/^\.\.?\/.*\.js$/.test(specifier)) throw error;
      found = next(specifier.slice(0, -3) + ".ts", context);
    }
    const path = pathOf(found.url), from = pathOf(context.parentURL);
    // The case's own files use each other directly; every other file's calls to them are the test's.
    return modules.includes(path) && from !== null && from !== "probe.mjs" && !modules.includes(from) ? { url: "capture:" + path, format: "module", shortCircuit: true } : found;
  },
  load(url, context, next) {
    if (url === "capture:runner") return { format: "module", shortCircuit: true, source: "const held = globalThis.__capture.runner;\n" + exported("runner", Object.keys(runner)) + "\nexport default held.test;" };
    const path = url.startsWith("capture:") ? url.slice("capture:".length) : null;
    return path === null ? next(url, context)
      : { format: "module", shortCircuit: true, source: "const held = globalThis.__capture.modules[" + JSON.stringify(path) + "];\n" + exported(path, Object.keys(capture.modules[path])) };
  },
});

const scopes = inside => inside === null ? [] : [...scopes(inside.up), inside];
const started = new Set();
let running = "the file itself";
try {
  for (const path of modules) {
    const held = await import("./" + path);
    capture.modules[path] = Object.fromEntries(Object.keys(held).map(name => [name, watched(path, name, held[name])]));
  }
  await import("./" + testFile);
  const chosen = tests.filter(one => only === null || one.name.includes(only));
  for (const one of chosen) {
    running = JSON.stringify(one.name);
    const around = scopes(one.inside);
    for (const each of around) if (!started.has(each)) { started.add(each); for (const body of each.beforeAll) await body(); }
    for (const each of around) for (const body of each.beforeEach) await body();
    await one.body({ expect });
    for (const each of around.reverse()) for (const body of each.afterEach) await body();
    if (calls.length > ${MAX_CALLS}) break;
  }
  for (const each of started) for (const body of each.afterAll) await body();
  finish({ calls, left, tests: chosen.length });
} catch (error) {
  finish({ problem: running + ": " + String(error?.message ?? error).split("\n")[0].slice(0, 200) });
}
`;
