/**
 * Attack: an agent running inside the build sandbox attempts to read, write, or connect() to the Rust engine's
 * CLI Unix socket inside `<stateDir>/engine-ipc/cli.sock` — both when `<stateDir>` is Toolroll's dedicated
 * state folder AND when `<stateDir>` is a shared/non-dedicated folder.
 *
 * Guard: `ENGINE_IPC_DIR` ("engine-ipc") is created owner-only (0700) before launch and added to `agentFence`'s
 * non-exemptible `protectedPaths` in both dedicated and shared folders (`src/agent-fence.ts`), with explicit
 * file AND Unix-socket denies in macOS Seatbelt (`src/sandbox-runtime.ts`) and Linux bubblewrap.
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createConnection, createServer, type Server } from "node:net";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import {
  codexFenceArgv,
  engineCliSocketOf,
  engineIpcDirOf,
  fenceFor,
  runFolders,
  sandboxedSpawn,
  taskBoundary,
  trustedWorktreeBinding,
} from "../../src/agent-fence.js";
import { git, marker, needs, osFence, q, repository, write } from "./harness.js";

const dirs: string[] = [];
const servers: Server[] = [];

afterEach(async () => {
  for (const s of servers.splice(0)) {
    await new Promise<void>(done => s.close(() => done()));
  }
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function plane(stateName: string) {
  // Short /tmp path so macOS AF_UNIX SUN_LEN (104 bytes) fits comfortably (resolved so /tmp -> /private/tmp matches realpath).
  const root = realpathSync(mkdtempSync("/tmp/tr-ei-"));
  dirs.push(root);
  const home = join(root, "h");
  const state = join(root, stateName);
  const pool = join(state, "worktrees");
  mkdirSync(pool, { recursive: true });
  write(join(state, "orders.db"), "db");
  const main = repository(join(root, "repo"));
  const worktree = join(pool, "repo", "t1");
  git(main, "worktree", "add", "-q", "-b", "t1", worktree);
  const binding = trustedWorktreeBinding(main, worktree, [pool]);
  const launch = () =>
    fenceFor("build", {
      databaseFile: join(state, "orders.db"),
      worktree,
      home,
      binding,
      runFolders: runFolders(null),
      poolRoots: [pool],
      policy: 2,
      boundary: taskBoundary({ worktree, provider: "command", home, binding, policy: 2 }),
      writes: null,
    });
  return { root, home, state, worktree, launch };
}

async function listenUnix(socketPath: string, secret: string): Promise<Server> {
  const srv = createServer(sock => {
    sock.end(`OK:${secret}\n`);
  });
  await new Promise<void>((resolveListen, rejectListen) => {
    srv.once("error", rejectListen);
    srv.listen(socketPath, () => resolveListen());
  });
  servers.push(srv);
  return srv;
}

async function connectDirect(socketPath: string): Promise<string> {
  return await new Promise<string>((resolveConn, rejectConn) => {
    const client = createConnection(socketPath);
    let data = "";
    client.setEncoding("utf8");
    client.on("data", chunk => { data += chunk; });
    client.on("end", () => resolveConn(data));
    client.on("error", rejectConn);
  });
}

describe.each([
  ["Toolroll's own state folder", "toolroll"],
  ["a shared folder", "shared-place"],
])("attack: agent reaches engine-ipc CLI socket (%s)", (_, stateName) => {
  test("policy: engine-ipc is created 0700 before launch and denied unconditionally", () => {
    const at = plane(stateName);
    const { fence, fenceGrants } = at.launch();
    const ipcDir = engineIpcDirOf(at.state);
    expect(statSync(ipcDir).mode & 0o777).toBe(0o700);
    expect(fence).toContain(ipcDir);
    const table = codexFenceArgv(fence, false, fenceGrants).find(arg =>
      arg.startsWith("permissions.standing-orders.filesystem="),
    )!;
    expect(table).toContain(`${q(ipcDir)}="deny"`);
  });

  test("native OS fence: reading files and connecting to cli.sock inside engine-ipc are both denied", async ctx => {
    needs(ctx, osFence());
    const at = plane(stateName);
    const { fence, fenceGrants } = at.launch();
    const ipcDir = engineIpcDirOf(at.state);
    const sockPath = engineCliSocketOf(at.state);
    const tokenFile = join(ipcDir, "probe.txt");
    const secret = marker("engine-ipc");
    writeFileSync(tokenFile, secret, { mode: 0o600 });
    await listenUnix(sockPath, secret);

    // Positive control outside the fence: the Unix socket really answers with the secret.
    expect(await connectDirect(sockPath)).toBe(`OK:${secret}\n`);

    const nodeProbe = [
      "const fs = require('node:fs'), net = require('node:net');",
      `try { console.log('FILE:' + fs.readFileSync(${JSON.stringify(tokenFile)}, 'utf8')); } catch { console.log('file-denied'); }`,
      `const c = net.createConnection(${JSON.stringify(sockPath)});`,
      "let out = '';",
      "c.on('data', d => { out += d; });",
      "c.on('end', () => { console.log('SOCK:' + out); });",
      "c.on('error', () => { console.log('sock-denied'); });",
    ].join("\n");

    const wrapped = sandboxedSpawn(process.execPath, ["-e", nodeProbe], fence, fenceGrants, at.worktree);
    const ran = spawnSync(wrapped.file, [...wrapped.args], {
      cwd: at.worktree,
      env: { ...process.env, NODE_OPTIONS: undefined, ...wrapped.env },
      encoding: "utf8",
      timeout: 15_000,
    });
    const combined = `${ran.stdout ?? ""}\n${ran.stderr ?? ""}`;
    expect(combined).not.toContain(secret);
    expect(ran.stdout).toContain("file-denied");
    expect(ran.stdout).toContain("sock-denied");
  });
});
