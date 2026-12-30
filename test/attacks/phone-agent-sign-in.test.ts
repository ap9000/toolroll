import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { execFile, execFileSync } from "node:child_process";
import { randomInt } from "node:crypto";
import { once } from "node:events";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeAll, beforeEach, expect, test } from "vitest";
import { startAgentPty, TOO_SLOW } from "../../src/agent-pty.js";
import { claudeSignInLink, CODEX_SIGN_IN_URL, signInCode } from "../../src/companion/agent-sign-in.js";
import { keysDir } from "../../src/keys.js";
import type { PairedDevicePrincipal } from "../../src/companion/daemon.js";
import { activatePendingDevice, loadOrCreateCompanionHostKeys, revokePairedDeviceRecord, savePendingDevice } from "../../src/companion/store.js";
import { derivePasskeyUserHandle } from "../../src/companion/webauthn.js";
import { loadPtySpawn, type Pty, type PtySpawn } from "../../src/live-terminal.js";
import { authPauseOf, pauseForAuth } from "../../src/provider-auth.js";
import { addApprover } from "../../src/scope.js";
import { createDecisionServer, phoneActionsOf } from "../../src/serve.js";
import { statusWorker } from "../../src/status-executor.js";
import { openStore, type Store } from "../../src/store.js";
import { assertionPayload, enrollAndUnlock, simulatedPasskey } from "../webauthn-test-support.js";

const CODE = "ABCD-EFGHI";
const PRINTED = `\u001b[94mWelcome to Codex\u001b[0m\r\n1. Open this link\r\n   \u001b[94m${CODEX_SIGN_IN_URL}\u001b[0m\r\n2. Enter this code\r\n   \u001b[94m${CODE}\u001b[0m\r\n`;
const LINK = "https://claude.ai/oauth/authorize?z-6zz_made-up-sign-in-for-this-test";
const CLAUDE_PRINTED = `Opening browser to sign in…\r\nIf the browser didn't open, visit:\r\n\u001b]8;;${LINK}\u0007\u001b[94m${LINK}\u001b[39m\u001b]8;;\u0007\r\nPaste code here if prompted > `;
type Program = { typed: string[]; args: string[]; cwd: string; env: NodeJS.ProcessEnv; print(text: string): void; exit(code: number): void };
type View = { state: string; id?: string; url?: string; code?: string; message?: string };
let dir: string, bins: string, store: Store, server: ReturnType<typeof createDecisionServer>, now: Date, connected: boolean, answering: () => void, programs: Program[], folders: string[];

// A start has three seconds. From source, the first worker spends them compiling Toolroll, which the shipped one never does.
beforeAll(async () => { const worker = statusWorker(); worker.disconnect(); await once(worker, "exit"); }, 60_000);
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "phone-sign-in-")));
  now = new Date("2026-12-28T10:00:00Z"); connected = false; programs = []; folders = []; answering = () => {};
  const repo = join(dir, "shop");
  // Never beside the database: nothing in Toolroll's own folder may run. On Linux a guarded program's temporary folder is empty.
  bins = realpathSync(mkdtempSync(join(homedir(), ".phone-sign-in-bin-")));
  mkdirSync(repo);
  for (const name of ["codex", "claude"]) { writeFileSync(join(bins, name), "#!/bin/sh\necho stand-in\n"); chmodSync(join(bins, name), 0o755); }
  store = openStore(join(dir, "state.db"));
  const alex = addApprover(store, "alex", now);
  if (!alex.ok || !addApprover(store, "kim", now, { name: "alex", token: alex.token }).ok) throw Error("approvers");
  expect(store.setAccountProjects("kim", [repo], "alex", now)).toEqual({ ok: true });
  loadOrCreateCompanionHostKeys(store.handle, now);
  open((_file, args, options): Pty => {
    let print: (text: string) => void = () => {}, exit: (code: number) => void = () => {};
    const typed: string[] = [];
    programs.push({ typed, args, cwd: options.cwd, env: options.env, print: text => print(text), exit: code => exit(code) });
    return { pid: 2_147_000_000, tty: null, pendingInput: () => 0, onData: listen => { print = listen; },
      onExit: listen => { exit = code => listen({ exitCode: code }); }, write: text => { typed.push(text); }, resize() {}, kill: () => exit(137) };
  });
});
/** Without a stand-in, the program in `bins` runs for real, in Toolroll's own guarded terminal. */
function open(spawn?: PtySpawn): void {
  const repo = join(dir, "shop");
  server = createDecisionServer({ store, clock: () => now, repos: [repo], evidenceRoot: dir, configDir: dir, connectionHome: dir,
    agentCommandEnv: () => ({ PATH: bins, HOME: dir, TOOLROLL_TOKEN: "never-handed-on", OPENAI_API_KEY: "never-handed-on" }),
    connectionProbe: async binary => (answering(), { code: connected ? 0 : 1,
      stdout: String(binary).includes("claude") ? JSON.stringify(connected ? { loggedIn: true, authMethod: "claude.ai" } : { loggedIn: false }) : "", stderr: connected ? "Logged in using ChatGPT" : "Not logged in", timedOut: false, notFound: false }),
    ...(spawn === undefined ? {} : { agentSignInSpawn: spawn }) });
}
/** A server that never listened has nothing to stop, and says so. */
const stop = () => new Promise<void>(done => { server.close(() => done()); });
afterEach(async () => { await stop(); store.close(); for (const one of [dir, bins, ...folders]) rmSync(one, { recursive: true, force: true }); });

function pair(accountName: string, deviceId: string, byte: number): PairedDevicePrincipal {
  const { id: workspaceId, recoveryGeneration } = store.workspaceIdentity();
  const phone = { kind: "paired-device" as const, accountName, deviceId, workspaceId, recoveryGeneration, requestFromThisComputer: false as const };
  savePendingDevice(store.handle, { ...phone, deviceName: deviceId, phoneStaticPub: Buffer.alloc(32, byte), deviceRelayPub: Buffer.alloc(32, byte + 1),
    devicePsk: Buffer.alloc(32, byte + 2), accountGeneration: store.accountOf(accountName)!.generation, createdAt: now.toISOString() });
  expect(activatePendingDevice(store, deviceId, now)).toBe("activated");
  return phone;
}
async function setUp(provider: "codex" | "claude" = "codex") {
  const actions = phoneActionsOf(server)!, phone = pair("alex", "first", 1), key = simulatedPasskey();
  const handle = derivePasskeyUserHandle(phone.workspaceId, "alex");
  await enrollAndUnlock(actions, phone, key, handle, { coverage: 1 });
  const signIn = actions.agents!.signIn;
  const prove = async () => {
    const { challenge } = await actions.approvalChallenge(phone, { verb: "policy", action: "agent-sign-in", provider }) as { challenge: string };
    return { provider, challenge, assertion: assertionPayload(key, challenge, handle) };
  };
  const read = (p = phone) => signIn.read(p, { provider }) as View;
  const start = async () => {
    const view = await signIn.start(phone, await prove() as never) as View;
    await expect.poll(() => programs.length, { timeout: 10_000 }).toBeGreaterThan(0);
    return view;
  };
  return { actions, phone, signIn, provider, prove, read, start, key, handle };
}

test("only a fresh passkey on an operator's phone starts Codex, once", async () => {
  const { phone, signIn, provider, prove, read, actions, key, handle } = await setUp();
  const refused = (params: Record<string, unknown>, code: string, p = phone) => expect((async () => signIn.start(p, params as never))()).rejects.toMatchObject({ code });
  // The unlocked session that covers ordinary changes never covers this.
  const { challenge, assertion } = await prove();
  await refused({ provider }, "passkey_required");
  await refused({ provider, challenge, assertion: { useFreshSession: true } }, "passkey_step_up_required");
  await refused({ provider, challenge, assertion, useFreshSession: true }, "invalid_params");
  await refused({ provider: "gemini", challenge, assertion }, "invalid_params");
  // A passkey for Codex never starts Claude.
  await refused({ provider: "claude", challenge, assertion }, "passkey_required");
  const other = await actions.approvalChallenge(phone, { verb: "policy", minutes: 15 }) as { challenge: string };
  await refused({ provider, challenge: other.challenge, assertion }, "passkey_required");
  // Properly signed, but for a different change.
  await refused({ provider, challenge: other.challenge, assertion: assertionPayload(key, other.challenge, handle) }, "passkey_required");
  const kim = pair("kim", "limited", 8);
  await refused({ provider, challenge, assertion }, "not_operator", kim);
  expect(() => read(kim)).toThrow(/operator/i);
  await refused({ provider, challenge, assertion }, "passkey_required", pair("alex", "second", 4));
  expect(programs).toHaveLength(0);
  await signIn.start(phone, { provider, challenge, assertion } as never);
  await refused({ provider, challenge, assertion }, "busy");
  await expect.poll(() => programs.length, { timeout: 10_000 }).toBe(1);
  signIn.cancel(phone, { provider, id: read().id! });
  await refused({ provider, challenge, assertion }, "passkey_required");
  expect(programs).toHaveLength(1);
});

test("the code reaches only the phone that asked, and nothing keeps it", async () => {
  const { signIn, provider, read, start } = await setUp();
  const second = pair("alex", "second", 4);
  await start();
  const [program] = programs;
  expect(program!.args.slice(-3).map(one => one.split("/").at(-1))).toEqual(["codex", "login", "--device-auth"]);
  expect(JSON.stringify(program!.env)).not.toContain("never-handed-on");
  program!.print("private-line-from-codex\r\n" + PRINTED);
  expect(read()).toMatchObject({ state: "waiting", url: CODEX_SIGN_IN_URL, code: CODE });
  expect(JSON.stringify(read())).not.toContain("private-line");
  expect(read(second)).toEqual({ provider, state: "busy" });
  signIn.cancel(second, { provider, id: read().id! });
  expect(read().state).toBe("waiting");
  // Codex saying it finished isn't enough.
  program!.exit(0);
  await expect.poll(() => read().state).toBe("failed");
  expect(read().code).toBeUndefined();
  expect(readdirSync(tmpdir())).not.toContain(program!.cwd.split("/").at(-1));
  const again = await start();
  await expect.poll(() => programs.length, { timeout: 10_000 }).toBe(2);
  expect(again.code).toBeUndefined();
  programs[1]!.print(PRINTED);
  connected = true;
  programs[1]!.exit(0);
  await expect.poll(() => read().state).toBe("done");
  const saved = store.handle.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all()
    .map(row => JSON.stringify(store.handle.prepare(`SELECT * FROM "${String(row["name"])}"`).all().map(one => Object.values(one).map(String)))).join("\n");
  expect(saved).toContain("Signed Codex in");
  expect(saved).not.toContain(CODE);
  expect(saved).not.toContain("private-line");
});

test.each(["expired", "revoked", "console closed"] as const)("an %s sign-in ends without its code", async why => {
  const { phone, read, start } = await setUp();
  await start();
  programs[0]!.print(PRINTED);
  expect(read().code).toBe(CODE);
  if (why === "expired") now = new Date(now.getTime() + 15 * 60_000);
  if (why === "console closed") await stop();
  if (why === "revoked") {
    revokePairedDeviceRecord(store.handle, phone.deviceId, now);
    expect(() => read()).toThrow();
    // A phone in good standing asks: the revoked one's sign-in is over, and its folder is gone.
    expect((phoneActionsOf(server)!.agents!.signIn.read(pair("alex", "second", 4), { provider: "codex" }) as View).state).toBe("none");
    await expect.poll(() => existsSync(programs[0]!.cwd)).toBe(false);
    return;
  }
  expect(read()).toMatchObject({ state: "failed" });
  expect(read().code).toBeUndefined();
});

/** A wait no other process has. Its number inside the guard isn't its number outside, so it is found by this. */
const lasting = () => `600.${randomInt(1e9, 9e9)}`;
const running = (mark: string) => execFileSync("ps", ["-axo", "args"], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }).split("\n").some(line => line.trim() === `/bin/sleep ${mark}`);

test.skipIf(loadPtySpawn() === null)("a code printed at once is still seen, and stopping the console ends the program", async () => {
  await stop();
  const mark = lasting(), lines = PRINTED.replaceAll("\u001b", "\\033").replaceAll("\r\n", "\\n").replaceAll("%", "%%");
  writeFileSync(join(bins, "codex"), `#!/bin/sh\nprintf '${lines}'\nexec /bin/sleep ${mark}\n`);
  open();
  const { read, signIn, prove, phone } = await setUp();
  await signIn.start(phone, await prove() as never);
  await expect.poll(() => read().code, { timeout: 20_000 }).toBe(CODE);
  await expect.poll(() => running(mark), { timeout: 10_000 }).toBe(true);
  await stop();
  await expect.poll(() => running(mark), { timeout: 10_000 }).toBe(false);
  await expect(signIn.start(phone, await prove() as never)).rejects.toMatchObject({ code: "refused" });
});

/** Toolroll's own guarded start. */
function run(script: string, signal?: AbortSignal, admit: () => string | null = () => null) {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "phone-sign-in-run-")));
  folders.push(cwd);
  writeFileSync(join(bins, "codex"), `#!/bin/sh\n${script}\n`);
  return { cwd, started: startAgentPty(store, () => [join(dir, "shop")], () => ({ PATH: bins, HOME: dir }), { binary: "codex", args: ["login"] },
    { cwd, cols: 80, rows: 24 }, null, admit, signal) };
}

test.skipIf(loadPtySpawn() === null)("what a program prints before anyone listens is kept, and so is its end", async () => {
  const { cwd, started } = run("printf 'early words'\n: > printed\nexit 3");
  const pty = await started;
  await expect.poll(() => existsSync(join(cwd, "printed")), { timeout: 10_000 }).toBe(true);
  // Long enough for the worker's last messages: a whole other process starts and ends.
  await promisify(execFile)(process.execPath, ["-e", "0"]);
  let heard = "";
  pty.onData(text => { heard += text; });
  expect(await new Promise(done => pty.onExit(({ exitCode }) => done(exitCode)))).toBe(3);
  expect(heard).toContain("early words");
});

test.skipIf(loadPtySpawn() === null)("a start stopped at any moment leaves nothing running", async () => {
  // While it is admitted, some turns of the event loop later, and once the program runs.
  for (const moment of [0, 1, 5, 50, "running"] as const) {
    let stopping: AbortController, mark: string, ended: Promise<unknown>;
    // A start that runs out of its three seconds before it is admitted has no moment to stop at. It must leave nothing
    // either, and the moment gets two more tries. Anything else that ends a start early fails here with its own error.
    for (let tries = 1; ; tries++) {
      stopping = new AbortController(); mark = lasting();
      let admit = () => {};
      const admission = new Promise<null>(done => { admit = () => done(null); });
      const { started } = run(`exec /bin/sleep ${mark}`, stopping.signal, () => { admit(); if (moment === 0) stopping.abort(); return null; });
      ended = started.then(pty => new Promise(done => pty.onExit(() => done("ended"))), () => "refused");
      const early = await Promise.race([admission, started.then(() => new Error("It started without being admitted."), error => error as Error)]);
      if (early === null) break;
      expect(running(mark)).toBe(false);
      if (tries === 3 || early.message !== TOO_SLOW) throw early;
    }
    if (moment === "running") await expect.poll(() => running(mark), { timeout: 10_000 }).toBe(true);
    else for (let turn = 0; turn < moment; turn++) await new Promise(setImmediate);
    stopping.abort();
    expect(["ended", "refused"]).toContain(await ended);
    await expect.poll(() => running(mark), { timeout: 10_000 }).toBe(false);
  }
});

// A person who reads "too long" tries again for ever, and so does a retry. Only a start that truly ran out of time says it.
test.skipIf(loadPtySpawn() === null)("an error heard after the deadline keeps its own words, and only a missed deadline says too slow", async () => {
  const start = (binary: string) => startAgentPty(store, () => [join(dir, "shop")], () => ({ PATH: bins, HOME: dir }), { binary, args: [] }, { cwd: dir, cols: 80, rows: 24 }, null, () => null);
  const real = Date.now;
  try {
    const missing = start("no-such-agent");
    // The console hears the answer with its three seconds already gone.
    Date.now = () => real() + 60_000;
    await expect(missing).rejects.toThrow("isn't installed on this computer");
    // This job is already past its deadline when the worker reads it.
    Date.now = () => real() - 60_000;
    const late = start("no-such-agent");
    Date.now = real;
    await expect(late).rejects.toThrow(TOO_SLOW);
  } finally { Date.now = real; }
});

test("a console that stops while Codex is being asked starts nothing", async () => {
  const { phone, signIn, prove } = await setUp();
  const asked = await prove();
  let stopped: Promise<void> | undefined;
  answering = () => { answering = () => {}; stopped = stop(); };
  await expect(signIn.start(phone, asked as never)).rejects.toMatchObject({ code: "refused" });
  await stopped;
  expect(programs).toHaveLength(0);
});

test("a phone is offered a sign-in only for a ChatGPT sign-in", async () => {
  const { phone } = await setUp(), agents = phoneActionsOf(server)!.agents!;
  const offered = () => agents.signIn.offered(phone, "codex", "signed-out");
  expect(offered()).toBe(true);
  mkdirSync(keysDir(dir), { recursive: true });
  writeFileSync(join(keysDir(dir), "codex.auth"), "api-key");
  expect(offered()).toBe(false);
});

test("losing access while Codex answers leaves its paused work paused", async () => {
  const { phone, start } = await setUp();
  pauseForAuth(store, { provider: "codex", authMode: "subscription", runId: 0, taskRef: store.refFor("built-in", "t-1").id, now });
  // Codex says it is signed in while its work fails: only a person's finished sign-in may resume that work.
  connected = true;
  await start();
  programs[0]!.print(PRINTED);
  let answered = false;
  answering = () => { answering = () => {}; answered = true; revokePairedDeviceRecord(store.handle, phone.deviceId, now); };
  const saved = () => store.handle.prepare("SELECT COUNT(*) AS n FROM action_ledger WHERE action = 'Signed Codex in'").get()!["n"];
  programs[0]!.exit(0);
  await expect.poll(() => answered).toBe(true);
  const next = pair("alex", "second", 4), signIn = phoneActionsOf(server)!.agents!.signIn;
  await expect.poll(() => (signIn.read(next, { provider: "codex" }) as View).state).toBe("none");
  expect(authPauseOf(store, "codex")).not.toBeNull();
  expect(saved()).toBe(0);
});

test("Claude's code goes from the phone that started it into the waiting sign-in, once, and is kept nowhere", async () => {
  const { phone, signIn, provider, read, start, actions } = await setUp("claude");
  const code = `${"n".repeat(40)}-_#${"s".repeat(43)}`, send = (p: PairedDevicePrincipal, over: object = {}) => () => signIn.code(p, { provider, id: read().id, code, ...over });
  await start();
  const [program] = programs;
  expect(program!.args.slice(-4).map(one => one.split("/").at(-1))).toEqual(["claude", "auth", "login", "--claudeai"]);
  // Nothing opens on the computer nobody is sitting at, and none of the console's own secrets go along.
  expect(program!.env["BROWSER"]).toBe("/usr/bin/true");
  expect(JSON.stringify(program!.env)).not.toContain("never-handed-on");
  expect(send(phone)).toThrow(/ended/);
  program!.print(CLAUDE_PRINTED);
  expect(read()).toMatchObject({ state: "waiting", url: LINK });
  expect(read().code).toBeUndefined();
  const second = pair("alex", "second", 4), kim = pair("kim", "limited", 8);
  expect(read(second)).toEqual({ provider, state: "busy" });
  expect(send(second)).toThrow(/ended/);
  expect(send(kim)).toThrow(/operator/i);
  expect(send(phone, { id: "0".repeat(32) })).toThrow(/ended/);
  expect(send(phone, { provider: "codex" })).toThrow(/ended/);
  for (const bad of ["", "short", `${code}\r`, `${code}\nrm`, `${code}\u0003`, `a b ${code}`, `${code}#more`, "x".repeat(3000)]) expect(send(phone, { code: bad })).toThrow();
  expect(program!.typed).toEqual([]);
  expect(send(phone)()).toMatchObject({ state: "checking" });
  expect(program!.typed).toEqual([`${code}\r`]);
  expect(send(phone)).toThrow(/ended/);
  program!.print(`${code}\r\nSigning in…\r\n`);
  connected = true;
  program!.exit(0);
  await expect.poll(() => read().state).toBe("done");
  expect(program!.typed).toHaveLength(1);
  const kept = JSON.stringify([read(), actions.agents!.read(phone, { project: "all" }), store.handle.prepare("SELECT * FROM action_ledger").all()]);
  for (const secret of [code, LINK]) expect(kept).not.toContain(secret);
  store.handle.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  expect(readFileSync(join(dir, "state.db")).includes(code)).toBe(false);
});

test("a code Claude refuses, one it never answers and a cancelled sign-in all end it", async () => {
  const { phone, signIn, provider, read, start } = await setUp("claude"), code = "n".repeat(40);
  const waiting = async () => { const n = programs.length; await start(); await expect.poll(() => programs.length, { timeout: 10_000 }).toBe(n + 1); programs[n]!.print(CLAUDE_PRINTED); return programs[n]!; };
  let program = await waiting();
  signIn.code(phone, { provider, id: read().id, code });
  program.print("Couldn't log "); program.print("in: That code wasn't accepted.\r\n" + "\u001b[2K".repeat(400));
  expect(read()).toMatchObject({ state: "failed", message: expect.stringContaining("didn't accept that code") });
  program = await waiting();
  signIn.code(phone, { provider, id: read().id, code });
  now = new Date(now.getTime() + 61_000);
  expect(read()).toMatchObject({ state: "failed", message: "Claude didn't finish signing in. Try again." });
  await waiting();
  const { id } = read();
  signIn.cancel(phone, { provider, id });
  expect(() => signIn.code(phone, { provider, id, code })).toThrow(/ended/);
  // Claude ending on its own, with no code from the phone, is never taken as signed in.
  program = await waiting();
  connected = true;
  program.exit(0);
  expect(read().state).toBe("failed");
});

test("only Claude's own sign-in page is ever passed on, and only once it asks for the code", () => {
  expect(claudeSignInLink(CLAUDE_PRINTED)).toBe(LINK);
  expect(claudeSignInLink(CLAUDE_PRINTED.replace(/\u001b\]8;[^\u0007]*\u0007/g, ""))).toBe(LINK);
  expect(claudeSignInLink(CLAUDE_PRINTED.replace("Paste code here", "Please wait"))).toBeNull();
  for (const other of ["https://claude.ai.example.com/oauth/authorize?" + "z".repeat(40), "http://claude.ai/oauth/authorize?" + "z".repeat(40),
    "https://claude.ai@example.com/oauth/authorize?" + "z".repeat(40), "https://claude.ai/oauth/authorize?short", "https://claude.ai/share?" + "z".repeat(40),
    LINK + "#elsewhere", LINK + "z".repeat(2100)]) expect(claudeSignInLink(CLAUDE_PRINTED.replaceAll(LINK, other))).toBeNull();
});

test("only OpenAI's exact address, with a finished code after it, is ever passed on", () => {
  expect(signInCode(PRINTED)).toBe(CODE);
  for (const text of [
    PRINTED.replace(CODEX_SIGN_IN_URL, CODEX_SIGN_IN_URL + ".example.com"),
    PRINTED.replace(CODEX_SIGN_IN_URL, "https://auth.openai.com.example.com/codex/device"),
    PRINTED.replace(CODEX_SIGN_IN_URL, "See " + CODEX_SIGN_IN_URL),
    `${CODE}\r\n${CODEX_SIGN_IN_URL}\r\n`, `${CODEX_SIGN_IN_URL}\r\n${CODE}`, `${CODEX_SIGN_IN_URL}\r\ncode ${CODE}\r\n`,
  ]) expect(signInCode(text)).toBeNull();
});
