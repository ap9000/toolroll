import { afterEach, describe, expect, test } from "vitest";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { userInfo } from "node:os";
import { dirname, join } from "node:path";
import { listenLocal, mkTempDir } from "./_test-kit.js";
import { signInRefusedWords } from "./sign-in.js";
import { RELAY_CALL_ANSWERS } from "./relay.js";
import { assertIsolated, isolatedEnvironment } from "../../scripts/isolated-env.mjs";

const CLAUDE = process.env["TOOLROLL_TEST_REAL_CLAUDE"], SANDBOX = "/usr/bin/sandbox-exec";
const WHY_NOT = process.platform !== "darwin" ? "the isolation this evidence needs is the macOS sandbox (sandbox-exec)"
  : CLAUDE === undefined ? "set TOOLROLL_TEST_REAL_CLAUDE to the installed claude binary to record this evidence (the owner runs it once before a release)"
  : !existsSync(SANDBOX) ? "this Mac has no /usr/bin/sandbox-exec" : null;
const servers: Server[] = [], children: ChildProcess[] = [], dirs: string[] = [];
afterEach(async () => {
  for (const c of children.splice(0)) { try { c.kill("SIGKILL"); } catch {} }
  for (const s of servers.splice(0)) { s.closeAllConnections(); await new Promise(d => s.close(d)); }
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const above = (path: string): string[] => { const out: string[] = []; for (let at = path; ; at = dirname(at)) { out.push(at); if (at === dirname(at)) return out; } };
const profile = (world: string, binary: string, port: number) =>
  `(version 1)\n(allow default)\n(deny file-read* file-write*)\n(allow file-read* (subpath "/System") (subpath "/usr") (subpath "/dev") (literal "/") (literal ${JSON.stringify(binary)}))\n(allow file-read-metadata ${[...new Set([...above(world), ...above(binary)])].map(o => `(literal ${JSON.stringify(o)})`).join(" ")})\n(allow file-read* file-write* (subpath ${JSON.stringify(world)}))\n(allow file-write* (subpath "/dev"))\n(deny network-outbound)\n(allow network-outbound (remote ip "localhost:${port}"))\n(deny mach-lookup (global-name "com.apple.SecurityServer") (global-name "com.apple.securityd") (global-name "com.apple.security.agent") (global-name "com.apple.secd") (global-name "com.apple.trustd.agent"))\n`;

async function run(status: number, body: unknown, limitMs: number) {
  let calls = 0;
  const port = await listenLocal(createServer((req, res) => { req.resume(); req.on("end", () => { calls++; res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body)); }); }), servers);
  const root = mkTempDir(dirs, "so-real-claude-"), world = isolatedEnvironment({ root }) as { env: Record<string, string>; home: string; tmp: string }, cwd = join(root, "cwd"); mkdirSync(cwd);
  const binary = realpathSync(CLAUDE!), sandbox = join(root, "profile.sb"), own = join(userInfo().homedir, ".claude");
  writeFileSync(sandbox, profile(root, binary, port));
  if (existsSync(own)) expect(spawnSync(SANDBOX, ["-f", sandbox, "/bin/ls", own], { env: { PATH: "/usr/bin:/bin" } }).status).not.toBe(0);
  expect(spawnSync(SANDBOX, ["-f", sandbox, "/bin/ls", userInfo().homedir], { env: { PATH: "/usr/bin:/bin" } }).status).not.toBe(0);
  const env: Record<string, string> = { ...world.env, CLAUDE_CONFIG_DIR: join(world.home, ".claude"), CLAUDE_CODE_TMPDIR: world.tmp, DISABLE_TELEMETRY: "1", DISABLE_ERROR_REPORTING: "1", DISABLE_AUTOUPDATER: "1", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" };
  assertIsolated(env, { root });
  const child = spawn(SANDBOX, ["-f", sandbox, binary, "-p", "hi", "--model", "claude-sonnet-4-5"], { cwd, env: { ...env, ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}`, ANTHROPIC_AUTH_TOKEN: `tr-relay-${randomBytes(24).toString("hex")}` }, stdio: ["ignore", "pipe", "pipe"] });
  children.push(child); let out = "", stopped = false;
  child.stdout!.on("data", c => { out += String(c); }); child.stderr!.on("data", c => { out += String(c); });
  const guard = setTimeout(() => { stopped = true; child.kill("SIGKILL"); }, limitMs); // guard: bound kills a child that outlives its limit; the test waits on its exit
  const code = await new Promise<number | null>(d => child.once("exit", d)); clearTimeout(guard); expect(readdirSync(cwd)).toEqual([]);
  return { out, code, calls, stopped };
}
const TURN_ENDING = [...[401, 403].map(u => [`a sign-in Claude refused (${u})`, { type: "permission_error", message: signInRefusedWords(u) }] as const), ...(["unsettled", "check-failed", "no-sign-in", "sign-in-refused", "threads-off", "billing-mismatch"] as const).map(r => [r, { type: RELAY_CALL_ANSWERS[r].type, message: RELAY_CALL_ANSWERS[r].message }] as const)];

describe("the real Claude Code against the relay's answers", () => {
  test("every turn-ending refusal the relay sends is Toolroll's own 403", () => {
    for (const reason of ["unsettled", "check-failed", "no-sign-in", "sign-in-refused", "threads-off", "billing-mismatch"] as const) expect(RELAY_CALL_ANSWERS[reason], reason).toMatchObject({ status: 403, type: "permission_error" });
  });
  test.for(TURN_ENDING)("%s: the relay's 403 is shown once, in Toolroll's words, with no retry and no /login", { timeout: 120_000 }, async ([, error], ctx) => {
    if (WHY_NOT !== null) { ctx.skip(WHY_NOT); return; }
    const seen = await run(403, { type: "error", error }, 90_000);
    expect(seen.stopped).toBe(false); expect(seen.calls).toBe(1); expect(seen.code).not.toBe(0); expect(seen.out).toContain(error.message); expect(seen.out).not.toMatch(/\/login/);
  });
  test.for([[401, "authentication_error"], [503, "api_error"]] as const)("why not answer %i: the real client retries it and shows nothing while it does", { timeout: 60_000 }, async ([status, type], ctx) => {
    if (WHY_NOT !== null) { ctx.skip(WHY_NOT); return; }
    const seen = await run(status, { type: "error", error: { type, message: "no" } }, 30_000);
    expect(seen.calls).toBeGreaterThan(1);
  });
});
