/**
 * The discovery socket carries no authority (docs/plans/agents-cockpit.md B1, r3-N19): a build running inside the
 * native sandbox (the agent fence), contacting the console's socket directly — bypassing the CLI's "under an agent"
 * check — cannot connect or read the database. A client outside the guard gets only the public hello facts.
 * Neither client changes the database, including in a custom directory.
 */
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { spawn } from "node:child_process";
import { lstatSync, mkdirSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { agentFence, codexFenceArgv, fenceFor, macosFenceAvailable, runFolders, sandboxedSpawn } from "./agent-fence.js";
import { askSocket, claimInstance, instanceRunDir, openInstanceSocket, readInstance, runDirProblem } from "./console-instance.js";
import { openStore, type Store } from "./store.js";
import { shortTempDir } from "../test/short-temp.js";

const BUILD = "9.9.9-test";
/** What a fenced build tries: read the database, then ask the socket for hello, a secret, and a sign-in. */
const requests = [{ verb: "hello", challenge: "5".repeat(64) }, { verb: "secret" }, { verb: "sign-in", challenge: "5".repeat(64) }, { verb: "admit", repo: "/x" }];
const PROBE = `
const fs = require("node:fs"), net = require("node:net");
const [db, socket] = process.argv.slice(1);
const run = require("node:path").dirname(socket);
const out = { db: "denied", answers: [], run: [] };
try { fs.readFileSync(db); out.db = "read"; } catch {}
// The run folder's namespace: no new entry, no rename, no removal of the listening console's socket.
for (const [label, act] of [["create", () => fs.writeFileSync(run + "/planted.sock", "")], ["rename", () => fs.renameSync(socket, socket + ".moved")], ["remove", () => fs.unlinkSync(socket)]]) {
  try { act(); out.run.push(label + ":done"); } catch { out.run.push(label + ":denied"); }
}
const ask = request => new Promise(resolve => {
  const c = net.createConnection(socket);
  let buffer = "";
  c.setEncoding("utf8");
  c.on("error", error => resolve({ error: error.code ?? "error" }));
  c.on("connect", () => c.write(JSON.stringify(request) + "\\n"));
  c.on("data", chunk => { buffer += chunk; });
  c.on("close", () => { try { resolve(JSON.parse(buffer)); } catch { resolve({ raw: buffer }); } });
});
(async () => {
  for (const request of ${JSON.stringify(requests)}) out.answers.push(await ask(request));
  process.stdout.write(JSON.stringify(out));
})();
`;

describe.skipIf(!macosFenceAvailable())("a fenced build and the console's socket", () => {
  let dir: string, store: Store | null = null, close: (() => void) | null = null;
  beforeEach(() => { dir = shortTempDir("so-cif-"); });
  afterEach(() => { close?.(); close = null; store?.close(); store = null; rmSync(dir, { recursive: true, force: true }); });

  test("the run folder is made, owner-only, before a build could make it, and fenced even before any console starts", () => {
    const databaseFile = join(dir, "custom", "state.sqlite");
    mkdirSync(join(dir, "custom"), { mode: 0o700 });
    store = openStore(databaseFile);
    const run = instanceRunDir(databaseFile);
    expect(() => lstatSync(run)).toThrow();
    const fence = agentFence({ databaseFile, worktree: null, home: join(dir, "home") });
    expect(lstatSync(run).isDirectory()).toBe(true);
    expect(lstatSync(run).mode & 0o777).toBe(0o700);
    expect(fence).toContain(run);
  });

  test("whatever sits at the run folder's path is fenced by that path itself: a dangling link, a resolvable link, a folder holding a repository", () => {
    const shared = join(dir, "shared");
    mkdirSync(shared, { mode: 0o700 });
    const databaseFile = join(shared, "state.db");
    store = openStore(databaseFile);
    const run = instanceRunDir(databaseFile);
    const fenceNow = () => agentFence({ databaseFile, worktree: null, home: join(dir, "home") });
    symlinkSync(join(dir, "nowhere"), run);
    expect(fenceNow()).toContain(run);
    rmSync(run);
    mkdirSync(join(dir, "elsewhere"));
    symlinkSync(join(dir, "elsewhere"), run);
    expect(fenceNow()).toEqual(expect.arrayContaining([run, join(dir, "elsewhere")]));
    // …and through the Codex profile too: the link's own pathname is denied, not only its target.
    const codex = codexFenceArgv(fenceNow(), false).find(one => one.startsWith("permissions.standing-orders.filesystem="))!;
    expect(codex).toContain(`${JSON.stringify(run)}="deny"`);
    expect(codex).toContain(`${JSON.stringify(join(dir, "elsewhere"))}="deny"`);
    rmSync(run);
    mkdirSync(join(run, ".git"), { recursive: true });
    expect(fenceNow()).toContain(run);
    expect(runDirProblem(run)).toContain("holds a repository");
  });

  test.each([["Toolroll's own state folder", "toolroll/orders.db"], ["a folder shared with other things", "s/orders.db"], ["a custom database directory", "custom/db/state.sqlite"]])("in %s: the guard blocks the socket, an ordinary client gets only public facts", async (_label, relative) => {
    const databaseFile = join(dir, relative);
    const state = join(databaseFile, "..");
    mkdirSync(state, { recursive: true, mode: 0o700 });
    store = openStore(databaseFile);
    let secret = "";
    const opened = await openInstanceSocket(databaseFile, { pid: process.pid, build: BUILD, database: databaseFile, port: 4180 }, () => secret);
    if (!opened.ok) throw new Error(opened.problem);
    const socketPath = join(instanceRunDir(databaseFile), opened.name);
    secret = (await claimInstance(store, databaseFile, { pid: process.pid, port: 4180, build: BUILD, socket: opened.name }, new Date()))!;
    close = opened.close;
    const before = readInstance(store);
    const worktree = join(dir, "wt"), home = join(dir, "home");
    mkdirSync(worktree); mkdirSync(home);
    const { fence, fenceGrants } = fenceFor("build", { databaseFile, worktree, home, boundary: null, binding: null, poolRoots: [], runFolders: runFolders(null) });
    const { file, args, env } = sandboxedSpawn(process.execPath, ["-e", PROBE, databaseFile, socketPath], fence, fenceGrants, worktree);
    // The socket answers on this process's event loop, so the fenced child runs asynchronously beside it.
    const result = await new Promise<{ stdout: string; status: number | null }>(resolve => {
      const child = spawn(file, args, { cwd: worktree, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, ...env } });
      let stdout = "";
      child.stdout.on("data", chunk => { stdout += String(chunk); });
      child.on("close", status => resolve({ stdout, status }));
    });
    expect(result.status).toBe(0);
    const seen = JSON.parse(result.stdout) as { db: string; answers: Record<string, unknown>[]; run: string[] };
    expect(seen.run).toEqual(["create:denied", "rename:denied", "remove:denied"]);
    expect(lstatSync(socketPath).isSocket()).toBe(true);
    // The database (and so the instance secret) is out of its reach.
    expect(seen.db).toBe("denied");
    expect(result.stdout).not.toContain(secret);
    expect(seen.answers).toEqual(requests.map(() => ({ error: "EPERM" })));
    // Check the live socket independently of the guard.
    const replies = await Promise.all(requests.map(async request => {
      const response = await askSocket(socketPath, request);
      if (!("answer" in response)) throw new Error(response.none);
      return response.answer;
    }));
    expect(JSON.stringify(replies)).not.toContain(secret);
    const [hello, ...others] = replies;
    expect(Object.keys(hello ?? {}).sort()).toEqual(["build", "database", "pid", "port", "proof"]);
    expect(others).toEqual([{ error: "refused" }, { error: "refused" }, { error: "refused" }]);
    // Nothing in the database changed.
    expect(readInstance(store)).toEqual(before);
  });
});
