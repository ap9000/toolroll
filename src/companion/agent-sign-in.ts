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
export type StartSignIn = (program: { binary: string; args: readonly string[]; browser?: false }, pane: Pane, admit: () => string | null, stop: AbortSignal) => Promise<Pty>;

/** OpenAI's one address for a code sign-in. The phone checks the same constant before it opens anything. */
export const CODEX_SIGN_IN_URL = "https://auth.openai.com/codex/device";
/** The agents a phone can sign in, each by its own command. Codex shows a code to enter on OpenAI's page. Claude shows a
 * link, and its page then shows a code to give back. */
const AGENTS = {
  codex: { name: "Codex", program: { binary: "codex", args: ["login", "--device-auth"] }, expired: "The code expired. Try again." },
  claude: { name: "Claude", program: { binary: "claude", args: ["auth", "login", "--claudeai"], browser: false }, expired: "The link expired. Try again." },
} as const;
type Agent = keyof typeof AGENTS;
const isAgent = (value: string): value is Agent => Object.hasOwn(AGENTS, value);
const CODE = /^[A-Z0-9]{4}-[A-Z0-9]{4,6}$/;
/** Claude's sign-in page and nothing else: the phone checks the same shape before it opens it. */
const CLAUDE_LINK = /^https:\/\/claude\.ai\/oauth\/authorize\?[A-Za-z0-9_.~%&=+:-]{20,2048}$/;
/** What Claude's page hands back. No spaces or control characters, so it can only ever be typed as one line. */
const CLAUDE_CODE = /^[A-Za-z0-9_-]{6,1024}(?:#[A-Za-z0-9_-]{1,1024})?$/;
const LIMIT_MS = 15 * 60_000;
/** How long Claude has to accept a code. */
const ANSWER_MS = 60_000;
const WATCH_MS = 5_000;
const OUTPUT_CAP = 16 * 1024;
const failed = (agent: Agent) => `${AGENTS[agent].name} didn't finish signing in. Try again.`;

/** The code, once the program has printed OpenAI's exact address on a line of its own and then a code on another.
 * Nothing else it prints is ever kept, shown or logged. */
export function signInCode(output: string): string | null {
  const lines = output.replace(/\u001b\[[0-9;?]*[A-Za-z]/g, "").split(/[\r\n]+/).map(line => line.trim());
  const at = lines.indexOf(CODEX_SIGN_IN_URL);
  // The last line may still be arriving.
  return at < 0 ? null : lines.slice(at + 1, -1).find(line => CODE.test(line)) ?? null;
}

/** Claude's link, once it has printed it and is asking for the code. */
export function claudeSignInLink(output: string): string | null {
  const asked = output.indexOf("Paste code here");
  if (asked < 0) return null;
  const before = output.slice(0, asked);
  // A terminal link names its address whole, however the text beside it wraps.
  const named = [...before.matchAll(/\u001b\]8;[^;\u0007\u001b]*;([^\u0007\u001b]*)(?:\u0007|\u001b\\)/g)].map(one => one[1]!);
  const lines = before.replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, "").replace(/\u001b\[[0-9;?]*[A-Za-z]/g, "").split(/[\r\n]+/).map(line => line.trim());
  return [...named, ...lines].find(one => CLAUDE_LINK.test(one)) ?? null;
}

type State = "starting" | "waiting" | "sent" | "checking" | "done" | "failed";
type Attempt = { agent: Agent; device: string; account: string; id: string; state: State; code: string | null; link: string | null; expiresAt: number; message?: string; check(): void; end(state: "done" | "failed", message?: string): void;
  /** Types the code from Claude's page, once. */
  answer(code: string): void;
  /** Settles once its program has ended, and its folder is removed. */
  gone: Promise<void> };

/**
 * Signing an agent in from a paired iPhone. The agent runs its own sign-in on this computer and keeps the login there. The
 * phone that started it, and only that one, gets the address and Codex's one-time code, or sends back Claude's, which
 * works only for the sign-in waiting for it. Neither code is kept or logged. Each start needs a live passkey.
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
  const blocked = (agent: Agent): string | null => store.sessionPolicyRefusal(agent, null, "live terminals");
  function agentOf(params: Params): Agent {
    const agent = stringOf(params, "provider", true)!;
    return isAgent(agent) ? agent : refuse("invalid_params", "This agent can't be signed in from a phone.");
  }
  const mine = (p: Phone, one: Attempt): boolean => one.device === p.deviceId && one.account === p.accountName;

  function view(p: Phone, provider: Agent) {
    current?.check();
    const one = current;
    const over = one === null || one.state === "done" || one.state === "failed";
    // One sign-in at a time, whichever agent it is for.
    if (one === null || one.agent !== provider || !mine(p, one)) return { provider, state: over ? "none" as const : "busy" as const };
    return { provider, id: one.id, state: one.state === "sent" ? "checking" as const : one.state,
      ...(one.state !== "waiting" ? {} : { ...(one.code === null ? { url: one.link! } : { url: CODEX_SIGN_IN_URL, code: one.code }), expiresAt: new Date(one.expiresAt).toISOString() }),
      ...(one.message === undefined ? {} : { message: one.message }) };
  }

  const bindingOf = (provider: Agent) => ({ verb: "policy", action: "agent-sign-in", provider }) as const;

  function run(p: Phone, agent: Agent): void {
    const { name, program, expired } = AGENTS[agent], FAILED = failed(agent);
    const folder = mkdtempSync(join(tmpdir(), "toolroll-sign-in-"));
    const stop = new AbortController();
    let pty: Pty | null = null, output = "", left = () => {};
    const one: Attempt = { agent, device: p.deviceId, account: p.accountName, id: sha256(folder).slice(0, 32), state: "starting", code: null, link: null,
      expiresAt: runtime.clock().getTime() + LIMIT_MS,
      gone: new Promise<void>(done => { left = () => { rmSync(folder, { recursive: true, force: true }); done(); }; }),
      // Once the agent has finished, only its own status decides.
      check() { const why = open() ? problem() : null; if (why !== null) one.end("failed", why); },
      end(state, message) {
        if (one.state === "done" || one.state === "failed") return;
        clearInterval(watch);
        one.state = state; one.code = null; one.link = null; output = "";
        if (message !== undefined) one.message = message;
        stop.abort();
        if (pty !== null) { killGroup(pty.pid); pty.kill("SIGKILL"); }
        changed();
      },
      answer(code) {
        one.state = "sent"; one.link = null;
        one.expiresAt = Math.min(one.expiresAt, runtime.clock().getTime() + ANSWER_MS);
        pty?.write(`${code}\r`);
        changed();
      } };
    const open = () => one.state === "starting" || one.state === "waiting" || one.state === "sent";
    const over = () => one.state === "done" || one.state === "failed";
    const standing = (): string | null => !gate.stands(p) || !store.isInstanceOperator(p.accountName) ? "This iPhone's access changed." : blocked(agent);
    const problem = (): string | null => runtime.clock().getTime() >= one.expiresAt ? (one.state === "sent" ? FAILED : expired) : standing();
    const watch = setInterval(() => one.check(), WATCH_MS);
    watch.unref();
    current = one;
    void start(program, { cwd: folder, cols: 500, rows: 40 }, () => over() ? FAILED : problem(), stop.signal).then(started => {
      if (over()) { started.onExit(left); started.kill("SIGKILL"); return; }
      pty = started;
      pty.onData(data => {
        // Claude says no in words and keeps running. Only that is looked for, in the last thing it printed.
        if (one.state === "sent") {
          output += data;
          if (output.includes("Couldn't log in")) one.end("failed", "Claude didn't accept that code. Try again to get a new link.");
          else output = output.slice(-512);
          return;
        }
        if (one.state !== "starting" || output.length >= OUTPUT_CAP) return;
        output += data.slice(0, OUTPUT_CAP - output.length);
        if (agent === "codex") one.code = signInCode(output);
        else one.link = claudeSignInLink(output);
        if (one.code === null && one.link === null) return;
        output = ""; one.state = "waiting";
        changed();
      });
      pty.onExit(({ exitCode }) => {
        pty = null;
        left();
        if (over()) return;
        one.check();
        if (over()) return;
        if (exitCode !== 0 || (one.code === null && one.state !== "sent")) return one.end("failed", FAILED);
        one.state = "checking"; one.code = null; output = "";
        changed();
        void finish(one, p, () => over() ? FAILED : standing()).catch(() => one.end("failed", FAILED));
      });
    }).catch(() => { one.end("failed", `${name} couldn't start its sign-in. Try again in a moment.`); left(); });
  }

  /** The agent says it finished. Its own status command decides, and only then does its paused work start again. */
  async function finish(one: Attempt, p: Phone, refused: () => string | null): Promise<void> {
    const { agent } = one;
    const answer = await runtime.connectionCheck(agent, true);
    if (answer.state !== "connected") return one.end("failed", failed(agent));
    // The account could have lost its access while the agent answered. Its pause then stays for a current operator.
    const why = store.transact(() => {
      const problem = refused();
      if (problem !== null) return problem;
      const now = runtime.clock();
      store.recordAction({ at: now.toISOString(), actor: p.accountName, repo: null, taskId: null, runId: null, source: "request",
        action: `Signed ${AGENTS[agent].name} in`, outcome: "connected", detail: "from a paired iPhone" });
      liftAuthPause(store, agent, "person", p.accountName, now);
      return null;
    });
    if (why !== null) return one.end("failed", why);
    one.end("done");
    void runtime.checkLocalAgents(true).then(changed);
  }

  return {
    /** Whether the phone may offer it: the agent is here on its subscription, and is signed out or stopped on its sign-in. */
    offered: (p: Phone, agent: string, state: string): agent is Agent => isAgent(agent) && state !== "not-installed"
      && (state !== "signed-in" || authPauseOf(store, agent) !== null)
      && store.isInstanceOperator(p.accountName) && !store.isDemo() && blocked(agent) === null
      && readAuthMode(agent, runtime.providerHome) === "subscription" && canStart(),
    read: (p: Phone, params: Params) => {
      onlyKeys(params, ["provider"]);
      operator(p);
      return view(p, agentOf(params));
    },
    challenge: (p: Phone, params: Params) => {
      onlyKeys(params, ["verb", "action", "provider"]);
      operator(p);
      return bindingOf(agentOf(params));
    },
    start: async (p: Phone, params: Params, proof: PasskeyActionProof) => {
      onlyKeys(params, ["provider", "assertion", "challenge"]);
      operator(p);
      const agent = agentOf(params), { name } = AGENTS[agent], binding = bindingOf(agent);
      // An unlocked session never starts one: this always takes a passkey of its own.
      if (proof.kind === "lease") refuse("passkey_step_up_required", "Confirm this sign-in with your passkey.");
      if (closed) refuse("refused", failed(agent));
      const before = await runtime.connectionCheck(agent, true);
      if (closed) refuse("refused", failed(agent));
      if (before.state === "not-installed") refuse("refused", `${name} isn't installed.`);
      if (before.mode !== "subscription") refuse("refused", `${name} uses an API key, so there is nothing to sign in to.`);
      if (before.state === "connected" && authPauseOf(store, agent) === null) refuse("refused", `${name} is already signed in.`);
      current?.check();
      if (current !== null && current.state !== "done" && current.state !== "failed") refuse("busy", `A sign-in to ${AGENTS[current.agent].name} is already open. Finish or cancel it first.`);
      store.transact(() => {
        operator(p);
        const why = blocked(agent);
        if (why !== null) refuse("refused", why);
        const now = runtime.clock();
        const verified = verifyBoundPhoneAction(store, { accountName: p.accountName, repo: null, anyProject: true, verb: "policy",
          expectedBinding: binding, proof, now });
        if (!verified.ok) return refuse("passkey_required", verified.message);
        store.recordAction({ at: now.toISOString(), actor: p.accountName, repo: null, taskId: null, runId: null, source: "request",
          action: `Started ${name} sign-in`, outcome: "passkey",
          detail: passkeyProofDetail({ at: now, provedAtMs: verified.provedAtMs, generation: verified.accountGeneration, digest: sha256(JSON.stringify(binding)),
            verb: "policy", credentialId: verified.credentialId, pairedDeviceId: verified.deviceId, be: verified.be, bs: verified.bs }) });
      });
      run(p, agent);
      return view(p, agent);
    },
    cancel: (p: Phone, params: Params) => {
      onlyKeys(params, ["provider", "id"]);
      operator(p);
      const agent = agentOf(params);
      if (current !== null && current.agent === agent && mine(p, current) && current.id === stringOf(params, "id", true) && current.state !== "checking") current.end("failed", "Sign-in cancelled.");
      return view(p, agent);
    },
    /** Claude's one-time code, from the phone that started this sign-in, once. It is typed into the waiting program only. */
    code: (p: Phone, params: Params) => {
      onlyKeys(params, ["provider", "id", "code"]);
      operator(p);
      const agent = agentOf(params), code = stringOf(params, "code", true)!;
      if (!CLAUDE_CODE.test(code)) refuse("invalid_params", "That doesn't look like Claude's code. Copy all of it and try again.");
      current?.check();
      const one = current;
      if (one === null || one.agent !== agent || !mine(p, one) || one.id !== stringOf(params, "id", true) || one.state !== "waiting" || one.link === null) {
        return refuse("stale", "This sign-in ended. Try again.");
      }
      one.answer(code);
      return view(p, agent);
    },
    /** The console is stopping. Settles once nothing it started is left. */
    close: async (): Promise<void> => { closed = true; current?.end("failed", failed(current.agent)); await current?.gone; },
  };
}
