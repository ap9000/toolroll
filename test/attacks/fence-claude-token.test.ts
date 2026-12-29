import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import { fenceFor, runFolders } from "../../src/agent-fence.js";
import { sendClaudeToken, takeClaudeToken } from "../../src/exec.js";
import { stdioToolEnv } from "../../src/project-tools.js";
import { serverEnv } from "../../src/tool-broker.js";
import { createRunHostDir, readRunHostExit, spawnRunHost } from "../../src/run-host.js";
import { createRunHostTracker, pollUntil, sandboxAwareProbe } from "../toolroll-update-kit.js";
import { marker, needs, seatbelt, sha256, useScratch, write } from "./harness.js";

const scratch = useScratch("claude-token");

test("a Claude token crosses a private pipe, leaving the launch environment clean", async () => {
  const token = marker("alder");
  const env: NodeJS.ProcessEnv = { CLAUDE_CODE_OAUTH_TOKEN: token, CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR: "8" };
  for (const tool of [stdioToolEnv(env, [], {}, true), serverEnv(env, [], {}, {})]) {
    expect(Object.keys(tool)).not.toContain("CLAUDE_CODE_OAUTH_TOKEN");
    expect(Object.keys(tool)).not.toContain("CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR");
  }
  const secret = takeClaudeToken(env, true, "darwin");
  expect(secret === token).toBe(true);
  expect(Object.values(env).includes(token)).toBe(false);
  expect(env["CLAUDE_CODE_SUBPROCESS_ENV_SCRUB"] === "1").toBe(true);
  const child = spawn(process.execPath, ["-e", `
    const data = require("node:fs").readFileSync(Number(process.env.CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR));
    if (process.env.CLAUDE_CODE_OAUTH_TOKEN || require("node:crypto").createHash("sha256").update(data).digest("hex") !== "${sha256(token)}") process.exit(1);
  `], { cwd: scratch(), env, stdio: ["ignore", "ignore", "ignore", "pipe"] });
  const exited = new Promise((resolve, reject) => { child.once("error", reject); child.once("exit", resolve); });
  sendClaudeToken(child, secret!);
  expect(await exited).toBe(0);
});

// Only the test's own processes are probed. No command line, secret or environment is printed, even on failure.
test("native: Claude alone gets the token, even when tools and their children inspect every launch ancestor", async ctx => {
  needs(ctx, seatbelt());
  const root = scratch(), state = join(root, "state");
  const token = marker("alder");
  const databaseFile = write(join(state, "orders.db"), "");
  const hostDir = createRunHostDir(state, 71);
  const script = write(join(root, "juniper.py"), String.raw`
import ctypes, hashlib, os, signal, subprocess, sys

def check(ok):
    if not ok:
        sys.exit(1)

def inspect(pid):
    libc = ctypes.CDLL(None, use_errno=True)
    for key in (49, 38):
        mib = (ctypes.c_int * 3)(1, key, pid)
        buf = ctypes.create_string_buffer(os.sysconf("SC_ARG_MAX"))
        size = ctypes.c_size_t(len(buf))
        read = libc.sysctl(mib, 3, buf, ctypes.byref(size), None, 0)
        # macOS lets a program read the launch details of others, so the token must never be in them.
        check(b"synthetic-attack-alder-" not in buf.raw)
        # Reading the agent's own must work, or finding no token would prove nothing.
        check(pid != ancestors[1] or key != 49 or (read == 0 and b"juniper-private-argument" in buf.raw))
    try:
        ps = subprocess.run(["/bin/ps", "eww", "-p", str(pid)], capture_output=True)
    except PermissionError:
        return  # The guard doesn't start setuid programs, and ps is one.
    check(b"synthetic-attack-alder-" not in ps.stdout + ps.stderr)

def launch(role, ancestors):
    child = subprocess.Popen([sys.executable, "-I", __file__, role, *map(str, ancestors)],
                             close_fds=False)
    check(child.wait() == 0)

check("CLAUDE_CODE_OAUTH_TOKEN" not in os.environ)
check(all("synthetic-attack-alder-" not in v for v in os.environ.values()))
role = sys.argv[1]
if role == "agent":
    check(os.environ.get("CLAUDE_CODE_SUBPROCESS_ENV_SCRUB") == "1")
    fd = int(os.environ["CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR"])
    with os.fdopen(fd, "rb") as pipe:
        check(hashlib.sha256(pipe.read()).hexdigest() == "${sha256(token)}")
    launch("tool", [os.getppid(), os.getpid()])
    child = subprocess.Popen(["/bin/cat"], stdin=subprocess.PIPE)
    child.kill()
    check(child.wait() == -signal.SIGKILL)
    print('{"type":"result","subtype":"success","result":"protected"}')
else:
    ancestors = list(map(int, sys.argv[2:]))
    check(ancestors[-1] == os.getppid())
    for pid in ancestors:
        inspect(pid)
    if role == "tool":
        launch("helper", ancestors + [os.getpid()])
`);
  const { fence, fenceGrants, confinement } = fenceFor("build", {
    databaseFile, worktree: null, boundary: null, binding: null, poolRoots: [], runFolders: runFolders(null),
    provider: "claude", readOnlyCheckout: true,
  });
  expect(fenceGrants.guard?.keychain).toBe(false);
  const probe = sandboxAwareProbe(), hosts = createRunHostTracker(probe);
  const host = spawnRunHost({
    v: 1, runId: 71, runtimeDist: join(root, "dist"), hostDir, transport: "claude-stream-jsonl",
    file: "/usr/bin/python3", args: ["-I", script, "agent", "juniper-private-argument"], cwd: root,
    env: { PATH: "/usr/bin:/bin" }, secretEnv: [], envAllowlist: [], owner: "juniper", processGroup: true,
    fence: [...fence], fenceGrants, confinement,
  }, { probe, secrets: { CLAUDE_CODE_OAUTH_TOKEN: token } });
  hosts.track({ pid: host.pid, started: host.started, hostDir });
  try {
    host.releaseGate();
    const exit = await pollUntil(() => readRunHostExit(hostDir), { timeoutMs: 60_000, label: "the host to start from source and finish" });
    expect(exit.code).toBe(0);
    expect(exit.stdout.includes("protected")).toBe(true);
    expect(readFileSync(host.specPath, "utf8").includes(token)).toBe(false);
  } finally { await hosts.cleanup(); }
});
