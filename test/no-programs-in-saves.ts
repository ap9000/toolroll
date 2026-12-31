/**
 * No program is started while a save holds the database, waited for or not: everyone else waits with it, and gives up after
 * 250 ms. A test in which that happens fails, and says which save and who asked. scripts/guard-checks.mjs rule 12 finds the
 * direct calls in one file; this sees every call the tests reach, through any number of files.
 *
 * Only a Store's write transaction counts, including in memory. The databases that exist to hold git
 * (git-views.ts lockCheckout) aren't a Store. Do the work before the save: PreparedReads, or a plain read first.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { channel } from "node:diagnostics_channel";
import fs from "node:fs";
import childProcess from "node:child_process";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { afterAll, afterEach } from "vitest";

type Connection = { isTransaction: boolean; isOpen: boolean; prepare(sql: string): { get(): unknown }; exec(sql: string): void };
type Found = { program: string; ms: number; save: string; caller: string };

const key = Symbol.for("toolroll.test.programsInSaves");
const globals = globalThis as typeof globalThis & { [key]?: ReturnType<typeof state> };
function state() {
  return { held: new Set<Connection>(), stores: new WeakSet<Connection>(), others: new WeakSet<object>(), found: [] as Found[],
    allowed: new AsyncLocalStorage<{ active: boolean; existing: Set<Connection> }>() };
}
const observer = globals[key] ?? state();
const { held, stores, others, found, allowed } = observer;

/** Only locks already held by the fixture are exempt. A save it calls must still be watched. */
export function allowProgramsInSaves<T>(reason: string, body: () => T): T {
  if (reason.trim().length < 10) throw new Error("Say why this test starts a program while the database is held.");
  const scope = { active: true, existing: new Set(held) };
  return allowed.run(scope, () => {
    let pending = false;
    try {
      const result = body();
      if (result instanceof Promise) {
        pending = true;
        return result.finally(() => { scope.active = false; }) as T;
      }
      return result;
    } finally { if (!pending) scope.active = false; }
  });
}

/** This connection stands for another process in a test. Its lock isn't a save of ours, so a program started meanwhile holds
 * nobody up. What the test's own Store holds still counts. */
export const playsAnotherProcess = <T extends object>(db: T): T => { others.add(db); return db; };

/** What this test started during a save so far, and forget it: for the tests of this file. */
export const takeProgramsInSaves = (): Found[] => found.splice(0);

/** Whether this is a Store's file. A connection still being set up has no task table yet: asked again until it has. */
function isStore(db: Connection): boolean {
  if (others.has(db)) return false;
  if (stores.has(db)) return true;
  let store = false;
  try {
    store = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'task_ref'").get() !== undefined;
  } catch { /* not readable: not a Store's */ }
  if (store) stores.add(db);
  return store;
}

/** Frames every save goes through. */
const PLUMBING = /\b(?:beginWrite\w*|transact|settling|askedBefore|askingFirst|endingLeases|overWorkspace|taking|savepoint|inTransaction) \(src\/|\((?:src\/(?:busy-retry|sqlite-telemetry|statement-cache|asked-first)|test\/no-programs-in-saves)\.ts:/;
/** The outermost save is still on the stack: its lock is held only while its own code runs. */
function where(): { save: string; caller: string } {
  const limit = Error.stackTraceLimit;
  Error.stackTraceLimit = 100;
  const frames = (new Error().stack ?? "").split("\n").slice(1).filter(line => /[\\/](?:src|test)[\\/]/.test(line) && !line.includes("node_modules"))
    .map(line => line.trim().replace(/^at /, "").replace(/(?:file:\/\/)?\/\S*?\/((?:src|test)\/)/, "$1"));
  Error.stackTraceLimit = limit;
  const names = (from: readonly string[], most: number): string => from.filter(line => !PLUMBING.test(line)).slice(0, most).join(" < ") || "unknown";
  const save = frames.findLastIndex(line => /\btransact \(src\//.test(line));
  return { save: save < 0 ? "a BEGIN outside Store.transact, still open" : names(frames.slice(save + 1), 2), caller: names(frames, 7) };
}

// SQLite decides when the transaction actually ends, including RELEASE and partial rollbacks.
function track(db: Connection): void {
  if (!db.isTransaction) held.delete(db);
  else if (!held.has(db) && isStore(db)) held.add(db);
}

function takesWriter(sql: string): boolean {
  const op = sql.replace(/--[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\//g, " ");
  // This connection's own temporary table: nobody else waits for it.
  if (/^\s*(?:(?:INSERT(?:\s+OR\s+\w+)?\s+INTO|REPLACE\s+INTO|DELETE\s+FROM|UPDATE)\s+temp\s*\.|(?:CREATE|DROP)\s+TEMP(?:ORARY)?\b)[^;]*;?\s*$/i.test(op)) return false;
  return /(?:^|;)\s*(?:BEGIN\s+(?:IMMEDIATE|EXCLUSIVE)|INSERT|UPDATE|DELETE|REPLACE|CREATE|DROP|ALTER|REINDEX|ANALYZE|WITH\b[\s\S]*?\b(?:INSERT|UPDATE|DELETE|REPLACE))\b/i.test(op);
}

function holding(): boolean {
  for (const db of held) if (!db.isOpen || !db.isTransaction) held.delete(db);
  const scope = allowed.getStore();
  if (!scope?.active) return held.size > 0;
  return [...held].some(db => !scope.existing.has(db));
}

function install(): void {
  const effects = new WeakMap<Connection, (Found & { created?: string })[]>();
  const exclusive = new Map<number, string>();
  const open = fs.openSync, close = fs.closeSync;
  fs.openSync = (path, flags, mode) => {
    const fd = open(path, flags, mode);
    if (held.size && holding() && typeof path === "string" && (flags === "wx" || (typeof flags === "number" && (flags & fs.constants.O_EXCL)))) {
      exclusive.set(fd, path);
      for (const db of held) {
        const entries = effects.get(db) ?? [];
        entries.push({ program: "openSync", ms: 0, ...where(), created: path });
        effects.set(db, entries);
      }
    }
    return fd;
  };
  fs.closeSync = fd => { exclusive.delete(fd); close(fd); };
  channel("toolroll.save.replay").subscribe(() => {
    for (const db of held) {
      const effect = effects.get(db)?.find(one => !one.created || fs.existsSync(one.created));
      if (effect) found.push(effect);
    }
  });
  function watchEffect(target: object, name: string): void {
    const run = Reflect.get(target, name);
    Reflect.set(target, name, function (this: unknown, ...args: unknown[]) {
      const result = Reflect.apply(run, this, args);
      if (held.size && holding()) {
        if (name === "mkdirSync" && result === undefined && (args[1] as fs.MakeDirectoryOptions)?.recursive) return result;
        if (name === "writeFileSync" && typeof args[0] === "number" && exclusive.has(args[0])) return result;
        const created = name === "mkdirSync" && typeof result === "string" ? result : undefined;
        for (const db of held) {
          const entries = effects.get(db) ?? [];
          if (name === "unlinkSync" && entries.some(entry => entry.created === args[0])) continue;
          if (!entries.some(entry => !entry.created)) entries.push({ program: name, ms: 0, ...where(), ...(created ? { created } : {}) });
          effects.set(db, entries);
        }
      }
      return result;
    });
  }
  for (const name of ["writeFileSync", "appendFileSync", "renameSync", "rmSync", "unlinkSync", "mkdirSync", "copyFileSync", "truncateSync"]) watchEffect(fs, name);
  for (const name of ["setTimeout", "setInterval"]) watchEffect(globalThis, name);
  const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as { DatabaseSync: { prototype: Connection } };
  const exec = Reflect.get(DatabaseSync.prototype, "exec") as Connection["exec"];
  const prepare = Reflect.get(DatabaseSync.prototype, "prepare") as Connection["prepare"];
  DatabaseSync.prototype.exec = function (sql: string): void {
    try { exec.call(this, sql); }
    finally {
      if (!this.isOpen || !this.isTransaction) { held.delete(this); effects.delete(this); }
      else if (!held.has(this) && takesWriter(sql)) track(this);
    }
  };
  DatabaseSync.prototype.prepare = function (sql: string) {
    const statement = prepare.call(this, sql);
    const writes = takesWriter(sql);
    if (!writes && !/^\s*(?:ROLLBACK|END|COMMIT|RELEASE)\b/i.test(sql)) return statement;
    const settled = () => {
      if (this.isOpen && (held.has(this) || writes)) track(this);
    };
    for (const method of ["run", "get", "all", "iterate"]) {
      const call = Reflect.get(statement, method);
      if (typeof call !== "function") continue;
      Reflect.set(statement, method, function (this: unknown, ...args: unknown[]) {
        try { return Reflect.apply(call, this, args); }
        finally { settled(); }
      });
    }
    return statement;
  };
  for (const name of ["spawnSync", "execFileSync", "execSync"] as const) {
    const run = childProcess[name] as (...args: unknown[]) => unknown;
    (childProcess as unknown as Record<string, unknown>)[name] = function (this: unknown, ...args: unknown[]): unknown {
      if (held.size === 0 || !holding()) return run.apply(this, args);
      const at = performance.now();
      try { return run.apply(this, args); }
      finally { found.push({ program: String(args[0]).split(/[\\/]/).at(-1) ?? "unknown", ms: Math.round(performance.now() - at), ...where() }); }
    };
  }
  // A start that isn't waited for still makes the process under the lock, and what it answers comes after the save.
  const starting = <Of extends object>(on: Of, name: keyof Of, program: (first: unknown) => unknown): void => {
    const run = on[name] as (...args: unknown[]) => unknown;
    on[name] = function (this: unknown, ...args: unknown[]): unknown {
      if (held.size > 0 && holding()) {
        found.push({ program: String(program(args[0])).split(/[\\/]/).at(-1) ?? "unknown", ms: 0, ...where() });
      }
      return run.apply(this, args);
    } as Of[keyof Of];
  };
  // spawn, exec, execFile and fork all start their program here.
  starting(childProcess.ChildProcess.prototype as unknown as { spawn: unknown }, "spawn", options => (options as { file?: unknown }).file);
  // A terminal doesn't. It is watched once something loads it: loading it for every test would take 0.2 s each.
  const modules = createRequire(import.meta.url)("node:module") as { _load: (name: string, ...rest: unknown[]) => unknown };
  const load = modules._load;
  const watched = new WeakSet<object>();
  modules._load = function (this: unknown, name: string, ...rest: unknown[]): unknown {
    const loaded = load.call(this, name, ...rest);
    if (name === "@lydell/node-pty" && !watched.has(loaded as object)) {
      watched.add(loaded as object);
      starting(loaded as { spawn: unknown }, "spawn", file => file);
    }
    return loaded;
  };
  syncBuiltinESMExports();
}

function check(): void {
  held.clear();
  if (found.length === 0) return;
  const all = takeProgramsInSaves();
  throw new Error(`Programs ran under the write lock or an abandoned save left effects (${all.length}). Do this work before the save (src/prepared-reads.ts, src/asked-first.ts).\n` +
    [...new Map(all.map(one => [`${one.save}|${one.program}`, one])).values()].slice(0, 8).map(one => `- ${one.program} (${one.ms} ms)\n  save: ${one.save}\n  asked by: ${one.caller}`).join("\n"));
}
if (!globals[key]) {
  afterEach(check);
  afterAll(check);
  install();
  globals[key] = observer;
}
