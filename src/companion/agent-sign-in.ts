import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deviceActors, onlyKeys, refuse, sha256, stringOf } from "../engine-service.js";
import { readAuthMode } from "../keys.js";
import type { Pty } from "../live-terminal.js";
import { authPauseOf, liftAuthPause } from "../provider-auth.js";
import type { ServerRuntime } from "../server/runtime.js";
import { killGroup } from "../status-executor.js";
import type { PairedDevicePrincipal as Phone } from "./daemon.js";
import { verifyBoundPhoneAction, type PasskeyActionProof } from "./passkey-gate.js";
import { passkeyProofDetail } from "./webauthn.js";

type Params = Record<string, unknown>;
type Pane = { cwd: string; cols: number; rows: number };
/** Starts one of Toolroll's own commands through the guarded road the Agents screen uses (agent-pty.ts). */
export type StartSignIn = (program: { binary: string; args: readonly string[] }, pane: Pane, admit: () => string | null, stop: AbortSignal) => Promise<Pty>;

/** OpenAI's one address for a code sign-in. The phone checks the same constant before it opens anything. */
export const CODEX_SIGN_IN_URL = "https://auth.openai.com/codex/device";
const PROGRAM = { binary: "codex", args: ["login", "--device-auth"] } as const;
const CODE = /^[A-Z0-9]{4}-[A-Z0-9]{4,6}$/;
const LIMIT_MS = 15 * 60_000;
const WATCH_MS = 5_000;
const OUTPUT_CAP = 16 * 1024;
const FAILED = "Codex didn't finish signing in. Try again.";

/** The code, once the program has printed OpenAI's exact address on a line of its own and then a code on another.
 * Nothing else it prints is ever kept, shown or logged. */
export function signInCode(output: string): string | null {
  const lines = output.replace(/\u001b\[[0-9;?]*[A-Za-z]/g, "").split(/[\r\n]+/).map(line => line.trim());
  const at = lines.indexOf(CODEX_SIGN_IN_URL);
  // The last line may still be arriving.
  return at < 0 ? null : lines.slice(at + 1, -1).find(line => CODE.test(line)) ?? null;
}

type State = "starting" | "waiting" | "checking" | "done" | "failed";
type Attempt = { device: string; account: string; id: string; state: State; code: string | null; expiresAt: number; message?: string; check(): void; end(state: "done" | "failed", message?: string): void;
  /** Settles once its program has ended, and its folder is removed. */
  gone: Promise<void> };

/**
 * Signing Codex in from a paired iPhone. Codex runs its own code sign-in on this computer and keeps the login there; the
 * phone gets only the address and the one-time code, and only the phone that started it. Each start needs a live passkey.
 * One attempt at a time, in memory, ended at 15 minutes, on cancel, when the phone's access ends, or with the console.
 */
export function createAgentSignIn(runtime: ServerRuntime, start: StartSignIn, canStart: () => boolean, changed: () => void) {
  const { store } = runtime;
  const gate = deviceActors(runtime, { sameWorkspace: true });
  let current: Attempt | null = null, closed = false;

  function operator(p: Phone): void {
    gate.admit(p);
    if (!store.isInstanceOperator(p.accountName) || store.isDemo()) refuse("not_operator", "Only an instance operator can sign agents in.");
  }
  const blocked = (): string | null => store.sessionPolicyRefusal("codex", null, "live terminals");
  function providerOf(params: Params): void {
    if (stringOf(params, "provider", true) !== "codex") refuse("invalid_params", "This agent can't be signed in from a phone.");
  }
  const mine = (p: Phone, one: Attempt): boolean => one.device === p.deviceId && one.account === p.accountName;

  function view(p: Phone) {
    current?.check();
    const one = current;
    if (one === null) return { provider: "codex", state: "none" as const };
    if (!mine(p, one)) return { provider: "codex", state: one.state === "done" || one.state === "failed" ? "none" as const : "busy" as const };
    return { provider: "codex", id: one.id, state: one.state,
      ...(one.state === "waiting" && one.code !== null ? { url: CODEX_SIGN_IN_URL, code: one.code, expiresAt: new Date(one.expiresAt).toISOString() } : {}),
      ...(one.message === undefined ? {} : { message: one.message }) };
  }

  const binding = { verb: "policy", action: "agent-sign-in", provider: "codex" } as const;

  function run(p: Phone): void {
    const folder = mkdtempSync(join(tmpdir(), "toolroll-sign-in-"));
    const stop = new AbortController();
    let pty: Pty | null = null, output = "", left = () => {};
    const one: Attempt = { device: p.deviceId, account: p.accountName, id: sha256(folder).slice(0, 32), state: "starting", code: null,
      expiresAt: runtime.clock().getTime() + LIMIT_MS,
      gone: new Promise<void>(done => { left = () => { rmSync(folder, { recursive: true, force: true }); done(); }; }),
      // Once Codex has finished, only its own status decides.
      check() { const why = open() ? problem() : null; if (why !== null) one.end("failed", why); },
      end(state, message) {
        if (one.state === "done" || one.state === "failed") return;
        clearInterval(watch);
        one.state = state; one.code = null; output = "";
        if (message !== undefined) one.message = message;
        stop.abort();
        if (pty !== null) { killGroup(pty.pid); pty.kill("SIGKILL"); }
        changed();
      } };
    const open = () => one.state === "starting" || one.state === "waiting";
    const over = () => one.state === "done" || one.state === "failed";
    const standing = (): string | null => !gate.stands(p) || !store.isInstanceOperator(p.accountName) ? "This iPhone's access changed." : blocked();
    const problem = (): string | null => runtime.clock().getTime() >= one.expiresAt ? "The code expired. Try again." : standing();
    const watch = setInterval(() => one.check(), WATCH_MS);
    watch.unref();
    current = one;
    void start(PROGRAM, { cwd: folder, cols: 200, rows: 40 }, () => over() ? FAILED : problem(), stop.signal).then(started => {
      if (over()) { started.onExit(left); started.kill("SIGKILL"); return; }
      pty = started;
      pty.onData(data => {
        if (one.state !== "starting" || output.length >= OUTPUT_CAP) return;
        output += data.slice(0, OUTPUT_CAP - output.length);
        const code = signInCode(output);
        if (code === null) return;
        one.code = code; output = ""; one.state = "waiting";
        changed();
      });
      pty.onExit(({ exitCode }) => {
        pty = null;
        left();
        if (over()) return;
        one.check();
        if (over()) return;
        if (exitCode !== 0 || one.code === null) return one.end("failed", FAILED);
        one.state = "checking"; one.code = null;
        changed();
        void finish(one, p, () => over() ? FAILED : standing()).catch(() => one.end("failed", FAILED));
      });
    }).catch(() => { one.end("failed", "Codex couldn't start its sign-in. Try again in a moment."); left(); });
  }

  /** Codex says it finished. Its own status command decides, and only then does its paused work start again. */
  async function finish(one: Attempt, p: Phone, refused: () => string | null): Promise<void> {
    const answer = await runtime.connectionCheck("codex", true);
    if (answer.state !== "connected") return one.end("failed", FAILED);
    // The account could have lost its access while Codex answered. Its pause then stays for a current operator.
    const why = store.transact(() => {
      const problem = refused();
      if (problem !== null) return problem;
      const now = runtime.clock();
      store.recordAction({ at: now.toISOString(), actor: p.accountName, repo: null, taskId: null, runId: null, source: "request",
        action: "Signed Codex in", outcome: "connected", detail: "from a paired iPhone" });
      liftAuthPause(store, "codex", "person", p.accountName, now);
      return null;
    });
    if (why !== null) return one.end("failed", why);
    one.end("done");
    void runtime.checkLocalAgents(true).then(changed);
  }

  return {
    /** Whether the phone may offer it: Codex is here on a ChatGPT sign-in, and is signed out or stopped on its sign-in. */
    offered: (p: Phone, state: string): boolean => state !== "not-installed" && (state !== "signed-in" || authPauseOf(store, "codex") !== null)
      && store.isInstanceOperator(p.accountName) && !store.isDemo() && blocked() === null
      && readAuthMode("codex", runtime.providerHome) === "subscription" && canStart(),
    read: (p: Phone, params: Params) => {
      onlyKeys(params, ["provider"]);
      operator(p); providerOf(params);
      return view(p);
    },
    challenge: (p: Phone, params: Params) => {
      onlyKeys(params, ["verb", "action", "provider"]);
      operator(p); providerOf(params);
      return binding;
    },
    start: async (p: Phone, params: Params, proof: PasskeyActionProof) => {
      onlyKeys(params, ["provider", "assertion", "challenge"]);
      operator(p); providerOf(params);
      // An unlocked session never starts one: this always takes a passkey of its own.
      if (proof.kind === "lease") refuse("passkey_step_up_required", "Confirm this sign-in with your passkey.");
      if (closed) refuse("refused", FAILED);
      const before = await runtime.connectionCheck("codex", true);
      if (closed) refuse("refused", FAILED);
      if (before.state === "not-installed") refuse("refused", "Codex isn't installed.");
      if (before.mode !== "subscription") refuse("refused", "Codex uses an API key, so there is nothing to sign in to.");
      if (before.state === "connected" && authPauseOf(store, "codex") === null) refuse("refused", "Codex is already signed in.");
      current?.check();
      if (current !== null && current.state !== "done" && current.state !== "failed") refuse("busy", "A Codex sign-in is already open. Finish or cancel it first.");
      store.transact(() => {
        operator(p);
        const why = blocked();
        if (why !== null) refuse("refused", why);
        const now = runtime.clock();
        const verified = verifyBoundPhoneAction(store, { accountName: p.accountName, repo: null, anyProject: true, verb: "policy",
          expectedBinding: binding, proof, now });
        if (!verified.ok) return refuse("passkey_required", verified.message);
        store.recordAction({ at: now.toISOString(), actor: p.accountName, repo: null, taskId: null, runId: null, source: "request",
          action: "Started Codex sign-in", outcome: "passkey",
          detail: passkeyProofDetail({ at: now, provedAtMs: verified.provedAtMs, generation: verified.accountGeneration, digest: sha256(JSON.stringify(binding)),
            verb: "policy", credentialId: verified.credentialId, pairedDeviceId: verified.deviceId, be: verified.be, bs: verified.bs }) });
      });
      run(p);
      return view(p);
    },
    cancel: (p: Phone, params: Params) => {
      onlyKeys(params, ["provider", "id"]);
      operator(p); providerOf(params);
      if (current !== null && mine(p, current) && current.id === stringOf(params, "id", true) && current.state !== "checking") current.end("failed", "Sign-in cancelled.");
      return view(p);
    },
    /** The console is stopping. Settles once nothing it started is left. */
    close: async (): Promise<void> => { closed = true; current?.end("failed", FAILED); await current?.gone; },
  };
}
