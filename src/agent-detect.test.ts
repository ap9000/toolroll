/**
 * Instant start's detection (agent-detect.ts) against stand-in agent CLIs on a PATH this test owns, with fake login
 * files in a throwaway home: signed in, installed but not signed in, not installed, a status command that hangs, and a
 * stand-in that prints a token. Every stand-in writes the arguments it was run with to a log, so the test sees exactly
 * which commands ran: only the two status commands, never a model call, never an ACP agent or Gemini CLI itself.
 */
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { delimiter, join, relative } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { launchOf } from "./acp-attest.js";
import { AGENT_SETUP, agentUsesOf, DETECT_TIMEOUT_MS, DIRECT_CHAT_RUNS_ON, detectAgents, detectionLines, detectionReport, firstRunAgentLines, notInstalledWords, npmRegistryOf, withNext, type AgentDetection } from "./agent-detect.js";
import { agentsReadOf } from "./engine-reads.js";
import { DIRECT_CHAT_PROVIDERS } from "./agent-thread/providers.js";
import type { DetectedAgent, DetectedAgentId, DetectedState } from "./agent-detect.js";
import { agentsReadSchema } from "./contracts/engine-api.js";
import { answerStandsMs, createConnectionChecker, SIGNED_OUT_RECHECK_MS, signInFacts } from "./provider-connection.js";
import { codexLimitsPass, codexSignedInNow, readCodexLimits } from "./codex-limits.js";
import { register } from "./runner.js";
import { openStore } from "./store.js";
import { BACKGROUND_STATUS_TIMEOUT_MS, prepareCommand, statusProbe } from "./status-probe.js";
import { boundedAcl } from "./trusted-path.js";
import { acpCheckedHere, acpCheckEvidenceHere } from "./welcome-facts.js";

const TOKEN = "sk-ant-oat01-DETECTION-MUST-NEVER-ECHO-THIS";
const CODEX_TOKEN = "sk-proj-ALSO-NEVER-ECHOED-0123456789";

let dir: string, bin: string, home: string, log: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "toolroll-detect-"));
  bin = join(dir, "bin");
  home = join(dir, "home");
  log = join(dir, "ran.log");
  mkdirSync(bin);
  mkdirSync(home);
  writeFileSync(log, "");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** A stand-in CLI: logs its name and arguments, then runs `body` (sh). */
function stub(name: string, body: string): void {
  const file = join(bin, name);
  writeFileSync(file, `#!/bin/sh\nprintf '%s\\n' "${name} $*" >> '${log}'\n${body}\n`);
  chmodSync(file, 0o755);
}
const ran = (): string[] => readFileSync(log, "utf8").split("\n").filter(line => line !== "");
const file = (path: string, text = "x"): void => { mkdirSync(join(path, ".."), { recursive: true }); writeFileSync(path, text); };
/** Detection on this test's PATH and home only. The deadline is generous here (a loaded test runner starts a process
 * slowly); the hang test sets its own, and the default is checked to stay under a second. */
const SLACK_MS = 5_000;
const detect = (env: Record<string, string> = {}, timeoutMs = SLACK_MS): Promise<AgentDetection> =>
  detectAgents({ env: { PATH: bin, HOME: home, ...env }, home, timeoutMs });
const stateOf = (detection: AgentDetection) => Object.fromEntries(detection.agents.map(one => [one.id, one.state]));
/** Everything a surface could show of a detection: the engine read, the CLI's report and its lines. */
const shown = (detection: AgentDetection): string => JSON.stringify([agentsReadOf(detection), detectionReport(detection), detection]);

const CLAUDE_SIGNED_IN = `echo '{"loggedIn":true,"authMethod":"claude.ai","subscriptionType":"max","email":"${TOKEN}@example.com","accessToken":"${TOKEN}"}'`;
const CLAUDE_SIGNED_OUT = `echo '{"loggedIn":false}'; exit 1`;

describe("what detection says about each agent", () => {
  test("signed in, installed but not signed in, and not installed; the first task goes to the signed-in one", async () => {
    stub("claude", `[ "$1 $2 $3" = "auth status --json" ] || exit 9\n${CLAUDE_SIGNED_IN}`);
    stub("codex", `[ "$1 $2" = "login status" ] || exit 9\necho 'Not logged in'; exit 1`);
    const detection = await detect();
    expect(stateOf(detection)).toMatchObject({ claude: "signed-in", codex: "signed-out", gemini: "not-installed", openrouter: "signed-out", opencode: "not-installed" });
    expect(detection.agents.find(one => one.id === "claude")).toMatchObject({ how: "Claude account", signIn: null, ready: true });
    expect(detection.agents.find(one => one.id === "codex")).toMatchObject({ signIn: "codex login", ready: false });
    expect(detection.firstTask).toBe("claude");
    expect(detectionLines(detection)).toEqual(["Your first task goes to Claude Code."]);
    // Only the two status commands ran: no model call, nothing else.
    expect(ran().sort()).toEqual(["claude auth status --json", "codex login status"]);
    // The engine read is its contract's shape.
    expect(agentsReadSchema.parse(agentsReadOf(detection))).toEqual(agentsReadOf(detection));
  });

  test("the status commands run side by side, so the whole look takes one deadline at most, and that's under a second", async () => {
    // Each answers only once the other has started: one after the other, neither ever would.
    const meet = (mine: string, other: string) => `: > '${dir}/${mine}'; until [ -e '${dir}/${other}' ]; do :; done`;
    stub("claude", `${meet("claude-up", "codex-up")}\n${CLAUDE_SIGNED_IN}`);
    stub("codex", `${meet("codex-up", "claude-up")}\necho 'Logged in using ChatGPT'`);
    expect(stateOf(await detect())).toMatchObject({ claude: "signed-in", codex: "signed-in" });
    expect(DETECT_TIMEOUT_MS).toBeLessThan(1_000);
  });

  test("Codex alone signed in: the first task goes to Codex (the preference order: Claude Code, then Codex)", async () => {
    stub("claude", CLAUDE_SIGNED_OUT);
    stub("codex", "echo 'Logged in using ChatGPT'");
    const detection = await detect();
    expect(detection.firstTask).toBe("codex");
    // Both signed in: Claude Code first.
    stub("claude", CLAUDE_SIGNED_IN);
    expect((await detect()).firstTask).toBe("claude");
  });

  test("none signed in: one plain line per installed agent; nothing installed: how to install one", async () => {
    stub("claude", CLAUDE_SIGNED_OUT);
    stub("codex", "echo 'Not logged in'; exit 1");
    stub("gemini", "exit 0");
    const none = await detect();
    expect(none.firstTask).toBeNull();
    expect(detectionLines(none)).toEqual([
      "Sign in to Claude Code: run `claude auth login`",
      "Sign in to Codex: run `codex login`",
      "Sign in to Gemini CLI: run `toolroll keys set gemini --key-file <file>`",
      "Sign in to OpenRouter: run `toolroll keys set openrouter --key-file <file>`",
    ]);
    rmSync(bin, { recursive: true });
    mkdirSync(bin);
    const empty = await detect();
    expect(Object.values(stateOf(empty)).every(state => state === "not-installed")).toBe(true);
    expect(detectionLines(empty)).toEqual([
      "Install one:",
      "  Claude Code: run `npm install -g @anthropic-ai/claude-code && claude auth login`",
      "  Codex: run `npm install -g @openai/codex && codex login`",
    ]);
    expect(firstRunAgentLines([], null, true)).toEqual(["Looking for agents on this computer…"]);
  });

  test("an installed forwarding launcher missing its executable reports a PATH issue", async () => {
    stub("codex", "exec toolroll-test-missing-codex");
    const detection = await detect();
    const codex = detection.agents.find(one => one.id === "codex")!;
    expect(codex).toMatchObject({ state: "unknown", ready: false });
    expect(codex.next).toContain("127");
    expect(detectionLines(detection)).toContain(`Codex: ${codex.next}`);
    expect(detection.firstTask).toBeNull();
  });

  test("a status command that hangs reads unknown at the deadline, and the rest still answer", async () => {
    // By its absolute path: the stand-ins' PATH has no `sleep`. It answers nothing until it is ended, long after this
    // test's own limit, so only the deadline can have answered.
    stub("claude", "exec /bin/sleep 3600");
    stub("codex", "echo 'Logged in using ChatGPT'");
    const detection = await detect({}, 1_500);
    expect(stateOf(detection)).toMatchObject({ claude: "unknown", codex: "signed-in" });
    expect(detection.agents.find(one => one.id === "claude")!.signIn).toBe("claude auth login");
    // Codex can take the first task; Claude Code's unknown sign-in isn't counted as signed in.
    expect(detection.firstTask).toBe("codex");
    expect(DETECT_TIMEOUT_MS).toBeLessThan(1_000);
  });

  test("a stand-in that prints a token: nothing it printed is kept or shown", async () => {
    stub("claude", CLAUDE_SIGNED_IN);
    stub("codex", `echo 'Logged in using ChatGPT'; echo '${CODEX_TOKEN}'; echo '${CODEX_TOKEN}' >&2`);
    const detection = await detect();
    expect(stateOf(detection)).toMatchObject({ claude: "signed-in", codex: "signed-in" });
    expect(shown(detection)).not.toContain(TOKEN);
    expect(shown(detection)).not.toContain(CODEX_TOKEN);
    // A login file's contents are never read: a token inside one never reaches anything shown.
    stub("opencode", "exit 0");
    file(join(home, ".local", "share", "opencode", "auth.json"), `{"anthropic":{"type":"api","key":"${TOKEN}"}}`);
    const again = await detect({ XDG_DATA_HOME: join(home, ".local", "share") });
    expect(stateOf(again).opencode).toBe("signed-in");
    expect(shown(again)).not.toContain(TOKEN);
  });
});

describe("a signed-out agent is never started beyond its status command (eight stranger 2)", () => {
  test("Codex signed out: the limits loop never starts its app server, and its sign-in is asked again less and less often, or at once on demand", async () => {
    stub("codex", `[ "$1 $2" = "login status" ] || { echo started >&2; exit 0; }\necho 'Not logged in'; exit 1`);
    let now = Date.parse("2026-11-15T09:00:00.000Z");
    const check = createConnectionChecker({ home, env: { PATH: bin, HOME: home }, clock: () => new Date(now) });
    const store = openStore(":memory:");
    try {
      const signedIn = async () => (await check("codex")).state === "connected";
      const read = () => readCodexLimits({ command: join(bin, "codex"), timeoutMs: 2_000, graceMs: 200 });
      // A pass every two minutes for half an hour: asked at 0, 2, 4, 12 and 22 minutes (backing off to every ten).
      for (let minute = 0; minute <= 30; minute += 2) {
        expect(await codexLimitsPass(store, { signedIn, read })).toBe("skipped");
        now += 2 * 60_000;
      }
      expect(ran()).toEqual(Array(5).fill("codex login status"));
      expect(answerStandsMs("signed-out", 99)).toBe(SIGNED_OUT_RECHECK_MS);
      expect(answerStandsMs("connected", 99)).toBe(30_000);
      // On demand (Check again, a finished sign-in): asked at once.
      expect((await check("codex", true)).state).toBe("signed-out");
      expect(ran()).toHaveLength(6);
      // Signed in now: the next fresh answer lets the read through (the read itself is a stand-in here).
      stub("codex", `[ "$1 $2" = "login status" ] || exit 9\necho 'Logged in using ChatGPT'`);
      expect((await check("codex", true)).state).toBe("connected");
      let reads = 0;
      expect(await codexLimitsPass(store, { signedIn, read: async () => { reads += 1; return null; } })).toBe("read");
      expect(reads).toBe(1);
      // Nothing but the status command ever ran.
      expect(new Set(ran())).toEqual(new Set(["codex login status"]));
    } finally { store.close(); }
  });
});

describe("a cached sign-in never starts Codex after a sign-out", () => {
  test("signed in when the answer was cached, signed out since: the fresh check right before the start sees it, and nothing starts", async () => {
    stub("codex", `[ "$1 $2" = "login status" ] || { echo started >&2; exit 0; }\necho 'Logged in using ChatGPT'`);
    const now = Date.parse("2026-11-16T09:00:00.000Z");
    const check = createConnectionChecker({ home, env: { PATH: bin, HOME: home }, clock: () => new Date(now) });
    const store = openStore(":memory:");
    try {
      let reads = 0;
      const read = async () => { reads += 1; return null; };
      expect(await codexLimitsPass(store, { signedIn: () => codexSignedInNow(check), read })).toBe("read");
      expect(reads).toBe(1);
      // Signed out now; the cached answer (still fresh by the clock) says signed in.
      stub("codex", `[ "$1 $2" = "login status" ] || { echo started >&2; exit 0; }\necho 'Not logged in'; exit 1`);
      expect((await check("codex")).state).toBe("connected");
      expect(await codexLimitsPass(store, { signedIn: () => codexSignedInNow(check), read })).toBe("skipped");
      expect(reads).toBe(1);
      // A signed-out answer keeps its back-off: the next pass asks nothing at all.
      const asked = ran().length;
      expect(await codexLimitsPass(store, { signedIn: () => codexSignedInNow(check), read })).toBe("skipped");
      expect(ran()).toHaveLength(asked);
      expect(new Set(ran())).toEqual(new Set(["codex login status"]));
    } finally { store.close(); }
  });
});

describe("the other agents: looked at, never run", () => {
  test("ACP agents: found on PATH, signed in by their own login file, never executed", async () => {
    for (const name of ["opencode", "cursor-agent", "cline", "qwen", "goose", "grok", "copilot", "kiro-cli", "amp-acp", "droid"]) stub(name, `: > '${join(dir, "executed")}'`);
    file(join(home, ".local", "share", "opencode", "auth.json"));
    file(join(home, ".qwen", "oauth_creds.json"));
    file(join(home, ".grok", "auth.json"));
    const detection = await detect();
    expect(stateOf(detection)).toMatchObject({
      opencode: "signed-in",
      qwen: "signed-in",
      grok: "signed-in",
      goose: "signed-out",
      cursor: "unknown",
      cline: "unknown",
      copilot: "unknown",
      kiro: "unknown",
      amp: "unknown",
      droid: "unknown",
    });
    file(join(home, ".cursor", "auth.json"));
    rmSync(join(home, ".local", "share", "opencode", "auth.json"));
    file(join(home, "Library", "Application Support", "opencode", "auth.json"));
    expect(stateOf(await detect())).toMatchObject({ cursor: "signed-in", opencode: "signed-in" });
    expect(stateOf(await detect({ XDG_DATA_HOME: join(home, "other") })).opencode).toBe("signed-out");
    // An ACP agent runs only through the gateway after its check: never here.
    expect(existsSync(join(dir, "executed"))).toBe(false);
    expect(ran()).toEqual([]);
    // Signed in but not checked: it can't take the first task yet, and its line says what to do.
    expect(detection.firstTask).toBeNull();
    expect(detectionLines(detection)).toContain("OpenCode is signed in. To give it tasks, check it once: run `toolroll agents check opencode --model <model>`. Pick one of its models.");
    expect(detectionLines(detection)).toContain("Grok Build is signed in. To give it tasks, check it once: run `toolroll agents check grok --model <model>`. Pick one of its models.");
    // An empty login file isn't a sign-in.
    writeFileSync(join(home, ".qwen", "oauth_creds.json"), "");
    writeFileSync(join(home, ".grok", "auth.json"), "");
    expect(stateOf(await detect())).toMatchObject({ qwen: "signed-out", grok: "signed-out" });
  });

  test("Antigravity never probes ~/.gemini/oauth_creds.json: passing check means signed in, otherwise unknown — run Check agent", async () => {
    stub("agy", `: > '${join(dir, "executed")}'`);
    // Without a passing check (and without oauth_creds.json): never "signed-out", always unknown — run Check agent.
    const unchecked = await detectAgents({ env: { PATH: bin, HOME: home }, home, timeoutMs: SLACK_MS });
    expect(unchecked.agents.find(one => one.id === "antigravity")).toMatchObject({ state: "unknown", how: "unknown — run Check agent" });
    expect(detectionReport(unchecked).join("\n")).toContain("unknown — run Check agent");
    // Even if Gemini CLI's ~/.gemini/oauth_creds.json exists, Antigravity still requires a passing check to report signed-in.
    file(join(home, ".gemini", "oauth_creds.json"), "{}");
    const withGeminiFile = await detectAgents({ env: { PATH: bin, HOME: home }, home, timeoutMs: SLACK_MS });
    expect(withGeminiFile.agents.find(one => one.id === "antigravity")).toMatchObject({ state: "unknown", how: "unknown — run Check agent" });
    const databaseFile = join(dir, "orders.db");
    const now = new Date("2026-12-01T12:00:00.000Z");
    file(join(dir, ".toolroll-run", "subscription-status.json"), JSON.stringify({ gemini: { connected: true, provider: "antigravity", observedAt: now.toISOString() } }));
    const observed = (clock: () => Date) => detectAgents({ env: { PATH: bin, HOME: home }, home, databaseFile, clock, routed: "antigravity", acpCheckEvidence: () => ({ kind: "none" }) });
    const fresh = await observed(() => now);
    expect(fresh.agents.find(one => one.id === "antigravity")).toMatchObject({ state: "signed-in", ready: false, signIn: null });
    expect(fresh.firstTask).toBeNull();
    expect(stateOf(await observed(() => new Date(now.getTime() + 3_600_000))).antigravity).toBe("unknown");
    // A passing check for antigravity on this runner means signed in.
    const checked = await detectAgents({ env: { PATH: bin, HOME: home }, home, timeoutMs: SLACK_MS, acpChecked: id => id === "antigravity" });
    expect(checked.agents.find(one => one.id === "antigravity")).toMatchObject({ state: "signed-in", how: "checked on this runner", signIn: null });
    expect(existsSync(join(dir, "executed"))).toBe(false);
  });

  test("Antigravity signed-in requires this computer's own runner, matching current launch, and no later failed check", async () => {
    const T0 = new Date("2026-12-01T12:00:00.000Z");
    const T1 = new Date("2026-12-02T09:00:00.000Z");
    const T2 = new Date("2026-12-03T10:00:00.000Z");
    stub("agy", "echo v1");
    const agyReal = realpathSync(join(bin, "agy"));
    const launchV1 = launchOf(agyReal, bin);
    if ("problem" in launchV1) throw new Error(launchV1.problem);

    const store = openStore(":memory:");
    try {
      const localHost = hostname();
      register(store, { name: "local-mac", host: localHost, capacity: 2, repos: ["/repo"], now: T0, newToken: () => "tok-local" });
      register(store, { name: "remote-mac", host: "other-mac.example.invalid", capacity: 2, repos: ["/repo"], now: T0, newToken: () => "tok-remote" });

      const runDetect = (pathDir = bin) => detectAgents({
        env: { PATH: pathDir, HOME: home },
        home,
        timeoutMs: SLACK_MS,
        acpChecked: acpCheckedHere(store, { host: localHost, env: { PATH: pathDir, HOME: home }, home }),
        acpCheckEvidence: acpCheckEvidenceHere(store, { host: localHost }),
      });

      // 1. Another runner's passing check never marks this computer signed in.
      store.recordAcpAttestation({
        provider: "antigravity", runner: "remote-mac", launch: launchV1,
        agent: { name: "Antigravity", version: "1.5" }, cliVersion: "1.5",
        models: ["gemini-4-neon-high"], checks: ["session-ok", "session-stop"], recordedBy: "alex",
      }, T0);
      expect(acpCheckedHere(store, { host: localHost, env: { PATH: bin, HOME: home }, home })("antigravity")).toBe(false);
      const fromOtherRunner = await runDetect();
      expect(fromOtherRunner.agents.find(one => one.id === "antigravity")).toMatchObject({
        state: "unknown",
        how: "unknown — run Check agent",
        signIn: "agy login",
      });
      expect(detectionReport(fromOtherRunner).join("\n")).toContain("unknown — run Check agent");

      // 2. Passing check on THIS computer's own runner for the currently resolved launch -> signed in.
      store.recordAcpAttestation({
        provider: "antigravity", runner: "local-mac", launch: launchV1,
        agent: { name: "Antigravity", version: "1.5" }, cliVersion: "1.5",
        models: ["gemini-4-neon-high"], checks: ["session-ok", "session-stop"], recordedBy: "alex",
      }, T0);
      expect(acpCheckedHere(store, { host: localHost, env: { PATH: bin, HOME: home }, home })("antigravity")).toBe(true);
      const valid = await runDetect();
      expect(valid.agents.find(one => one.id === "antigravity")).toMatchObject({
        state: "signed-in",
        how: "checked on this runner",
        signIn: null,
      });

      // 3a. Changed binary path on PATH invalidates signed-in -> "checked before (date) — check again".
      const bin2 = join(dir, "bin2");
      mkdirSync(bin2);
      writeFileSync(join(bin2, "agy"), "#!/bin/sh\necho v1\n");
      chmodSync(join(bin2, "agy"), 0o755);
      expect(acpCheckedHere(store, { host: localHost, env: { PATH: bin2, HOME: home }, home })("antigravity")).toBe(false);
      const differentPath = await runDetect(bin2);
      expect(differentPath.agents.find(one => one.id === "antigravity")).toMatchObject({
        state: "unknown",
        how: "checked before (2026-12-01) — check again",
        signIn: "agy login",
      });
      expect(detectionReport(differentPath).join("\n")).toContain("checked before (2026-12-01) — check again");

      // 3b. Changed binary bytes / launch digest at the same path invalidates signed-in.
      writeFileSync(agyReal, "#!/bin/sh\necho v2-modified\n");
      chmodSync(agyReal, 0o755);
      expect(acpCheckedHere(store, { host: localHost, env: { PATH: bin, HOME: home }, home })("antigravity")).toBe(false);
      const modifiedBinary = await runDetect(bin);
      expect(modifiedBinary.agents.find(one => one.id === "antigravity")).toMatchObject({
        state: "unknown",
        how: "checked before (2026-12-01) — check again",
        signIn: "agy login",
      });

      // Re-attest the updated binary so launch matches again -> signed in again.
      const launchV2 = launchOf(agyReal, bin);
      if ("problem" in launchV2) throw new Error(launchV2.problem);
      store.recordAcpAttestation({
        provider: "antigravity", runner: "local-mac", launch: launchV2,
        agent: { name: "Antigravity", version: "1.6" }, cliVersion: "1.6",
        models: ["gemini-4-neon-high"], checks: ["session-ok", "session-stop"], recordedBy: "alex",
      }, T0);
      expect((await runDetect(bin)).agents.find(one => one.id === "antigravity")?.state).toBe("signed-in");

      // 4. A later failed check on this computer's runner invalidates signed-in -> "checked before (date) — check again".
      const failedId = store.requestAcpCheck({ provider: "antigravity", runner: "local-mac", model: "gemini-4-neon-high", by: "alex" }, T1);
      expect(store.failAcpCheck(failedId, "session-ok: not authenticated", T1)).toBe(true);
      expect(acpCheckedHere(store, { host: localHost, env: { PATH: bin, HOME: home }, home })("antigravity")).toBe(false);
      const afterFailure = await runDetect(bin);
      expect(afterFailure.agents.find(one => one.id === "antigravity")).toMatchObject({
        state: "unknown",
        how: "checked before (2026-12-01) — check again",
        signIn: "agy login",
      });

      // 4b. Many later checks on OTHER runners never push this computer's failure out of view (no history cap).
      for (let i = 0; i < 60; i++) store.requestAcpCheck({ provider: "antigravity", runner: "remote-mac", model: "gemini-4-neon-high", by: "alex" }, T1);
      expect(acpCheckedHere(store, { host: localHost, env: { PATH: bin, HOME: home }, home })("antigravity")).toBe(false);

      // 5. A newer passing check after that failure restores signed-in.
      store.recordAcpAttestation({
        provider: "antigravity", runner: "local-mac", launch: launchV2,
        agent: { name: "Antigravity", version: "1.6" }, cliVersion: "1.6",
        models: ["gemini-4-neon-high"], checks: ["session-ok", "session-stop"], recordedBy: "alex",
      }, T2);
      expect((await runDetect(bin)).agents.find(one => one.id === "antigravity")).toMatchObject({
        state: "signed-in",
        how: "checked on this runner",
        signIn: null,
      });
    } finally {
      store.close();
    }
  });

  test("Gemini CLI and OpenRouter: key presence (or Gemini's own login file), never run", async () => {
    stub("gemini", `: > '${join(dir, "executed")}'`);
    stub("codex", "echo 'Not logged in'; exit 1");
    expect(stateOf(await detect())).toMatchObject({ gemini: "signed-out", openrouter: "signed-out" });
    const keyed = await detect({ GEMINI_API_KEY: "present", OPENROUTER_API_KEY: "present" });
    expect(stateOf(keyed)).toMatchObject({ gemini: "signed-in", openrouter: "signed-in" });
    expect(keyed.agents.find(one => one.id === "gemini")).toMatchObject({ how: "API key", ready: false, next: "To give it tasks, choose its models in Settings → Models." });
    // On its own Google login (keys auth gemini subscription, or existing google_accounts.json): the login file Gemini CLI writes.
    file(join(home, ".gemini", "google_accounts.json"), "{}");
    expect((await detect()).agents.find(one => one.id === "gemini")).toMatchObject({ state: "signed-in", how: "Google account" });
    file(join(home, ".toolroll", "keys", "gemini.auth"), "subscription");
    file(join(home, ".gemini", "oauth_creds.json"));
    expect((await detect()).agents.find(one => one.id === "gemini")).toMatchObject({ state: "signed-in", how: "Google account" });
    expect(existsSync(join(dir, "executed"))).toBe(false);
    expect(ran()).toEqual(["codex login status", "codex login status", "codex login status", "codex login status"]);
    // Chosen for builds (Settings → Models) and signed in: the first task goes to it.
    expect((await detectAgents({ env: { PATH: bin, HOME: home }, home, routed: "gemini", timeoutMs: SLACK_MS })).firstTask).toBe("gemini");
  });

  test("builds routed to an agent that isn't here: said first, and a signed-in agent says how to choose it", async () => {
    stub("codex", "echo 'Logged in using ChatGPT'");
    const detection = await detectAgents({ env: { PATH: bin, HOME: home }, home, routed: "claude", timeoutMs: SLACK_MS });
    expect(detection.firstTask).toBeNull();
    expect(detectionLines(detection)).toEqual([
      "Your tasks go to Claude Code, which isn't installed here. Install it: run `npm install -g @anthropic-ai/claude-code && claude auth login`",
      "Codex is signed in. To give it tasks, choose it in Settings → Models.",
      "Sign in to OpenRouter: run `toolroll keys set openrouter --key-file <file>`",
    ]);
  });
});

test("the engine's agents fixtures (the terminal workbench's snapshots read them) say what the lines would say", () => {
  for (const name of ["agents.json", "agents-none-signed-in.json"]) {
    const fixture = agentsReadSchema.parse(JSON.parse(readFileSync(new URL(`../test/fixtures/engine-api/${name}`, import.meta.url), "utf8")));
    expect(fixture.lines, name).toEqual(firstRunAgentLines(fixture.agents.map(one => ({ ...one, id: one.id as never })), fixture.firstTask?.id ?? null));
  }
});

describe("a status command runs only from a trusted install, with nothing of this process's environment", () => {
  /** A Claude Code stand-in that leaves a mark when it runs. */
  const marking = (folder: string): void => {
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "claude"), `#!/bin/sh\n: > '${join(dir, "executed")}'\n${CLAUDE_SIGNED_IN}\n`);
    chmodSync(join(folder, "claude"), 0o755);
  };
  const claudeOf = async (path: string, untrusted: readonly string[] = []) => {
    const detection = await detectAgents({ env: { PATH: path, HOME: home }, home, timeoutMs: SLACK_MS, untrusted: () => untrusted });
    return detection.agents.find(one => one.id === "claude")!.state;
  };

  test("found in a project folder (an absolute PATH entry): refused, nothing run", async () => {
    const project = join(dir, "shop");
    marking(join(project, "bin"));
    expect(await claudeOf(join(project, "bin"), [project])).toBe("unknown");
    expect(existsSync(join(dir, "executed"))).toBe(false);
    // The same stand-in outside every project runs (the control).
    expect(await claudeOf(join(project, "bin"))).toBe("signed-in");
    expect(existsSync(join(dir, "executed"))).toBe(true);
  });

  test("a PATH folder inside a project, or one others can write, is refused even when it links to a trusted binary elsewhere", async () => {
    // A trusted install outside every project; a link to it from a folder an agent (or anyone) could re-point.
    marking(join(dir, "good"));
    const project = join(dir, "shop");
    mkdirSync(join(project, "bin"), { recursive: true });
    symlinkSync(join(dir, "good", "claude"), join(project, "bin", "claude"));
    expect(await claudeOf(join(project, "bin"), [project])).toBe("unknown");
    const shared = join(dir, "shared-links");
    mkdirSync(shared);
    symlinkSync(join(dir, "good", "claude"), join(shared, "claude"));
    chmodSync(shared, 0o777);
    expect(await claudeOf(shared)).toBe("unknown");
    expect(existsSync(join(dir, "executed"))).toBe(false);
  });

  test("found through a relative PATH entry: refused, nothing run (and no later match is tried instead)", async () => {
    marking(join(dir, "rel"));
    stub("claude", CLAUDE_SIGNED_IN);
    expect(await claudeOf(`${relative(process.cwd(), join(dir, "rel"))}${delimiter}${bin}`)).toBe("unknown");
    expect(existsSync(join(dir, "executed"))).toBe(false);
    expect(ran()).toEqual([]);
  });

  test("a symlink into a folder others can write: refused, nothing run", async () => {
    marking(join(dir, "open"));
    chmodSync(join(dir, "open"), 0o777);
    symlinkSync(join(dir, "open", "claude"), join(bin, "claude"));
    expect(await claudeOf(bin)).toBe("unknown");
    expect(existsSync(join(dir, "executed"))).toBe(false);
  });

  test("a group-writable PATH folder, or a group-writable binary: refused, nothing run", async () => {
    const shared = join(dir, "shared", "bin");
    marking(shared);
    chmodSync(shared, 0o775);
    expect(await claudeOf(shared)).toBe("unknown");
    chmodSync(shared, 0o755);
    chmodSync(join(shared, "claude"), 0o775);
    expect(await claudeOf(shared)).toBe("unknown");
    expect(existsSync(join(dir, "executed"))).toBe(false);
    // Every sign-in check uses the same runner: the plain checker refuses it too.
    const check = createConnectionChecker({ home, env: { PATH: shared, HOME: home } });
    expect((await check("claude", true)).state).toBe("unverified");
    expect(existsSync(join(dir, "executed"))).toBe(false);
    // Never "sign-in unknown" without the reason (umask 0002): why, and the exact per-path repair; after it, it runs.
    const unknown = (await detectAgents({ env: { PATH: shared, HOME: home }, home, timeoutMs: SLACK_MS })).agents.find(one => one.id === "claude")!;
    expect(unknown.next).toMatch(/^Toolroll won't run its sign-in check: others can change it \(group- or world-writable\)\. Fix it: run `chmod go-w '[^']+\/claude'`, then `toolroll agents` to check again\.$/);
    execFileSync("/bin/sh", ["-c", /`(chmod go-w '[^']+')`/.exec(unknown.next!)![1]!]);
    expect(await claudeOf(shared)).toBe("signed-in");
  });

  test("its environment is built from nothing: no token, key, socket, loader or interpreter variable reaches it", async () => {
    const canaries: Record<string, string> = {
      GH_TOKEN: "canary-gh", AWS_SECRET_ACCESS_KEY: "canary-aws", SSH_AUTH_SOCK: "/home/me/canary.sock", NODE_OPTIONS: "--require /home/me/canary.js",
      DYLD_INSERT_LIBRARIES: "/home/me/canary.dylib", LD_PRELOAD: "/home/me/canary.so", ANTHROPIC_API_KEY: "canary-anthropic", OPENAI_API_KEY: "canary-openai",
      GEMINI_API_KEY: "canary-gemini", BASH_ENV: "/home/me/canary.sh",
    };
    const dump = join(dir, "env.txt");
    stub("claude", `export -p > '${dump}'\n${CLAUDE_SIGNED_IN}`);
    mkdirSync(join(home, ".claude"));
    const saved = { ...process.env };
    Object.assign(process.env, canaries);
    try {
      const detection = await detectAgents({ env: { ...process.env, PATH: bin, HOME: home, CLAUDE_CONFIG_DIR: join(home, ".claude") }, home, timeoutMs: SLACK_MS });
      expect(detection.agents.find(one => one.id === "claude")!.state).toBe("signed-in");
    } finally {
      for (const name of Object.keys(canaries)) { if (saved[name] === undefined) delete process.env[name]; else process.env[name] = saved[name]; }
    }
    const seen = readFileSync(dump, "utf8");
    for (const [name, value] of Object.entries(canaries)) { expect(seen, name).not.toContain(name); expect(seen, name).not.toContain(value); }
    // Its PATH: the launcher's pinned interpreter's folder (its `#!/bin/sh`), then this test's trusted folder (by real paths).
    const escape = (one: string) => one.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    expect(seen).toMatch(new RegExp(`PATH=["']?${escape(realpathSync("/bin"))}:${escape(realpathSync(bin))}["']?$`, "m"));
    expect(seen).toContain("CLAUDE_CONFIG_DIR");
  });

  test("at the deadline the command and everything it started are ended, by its own process group", async () => {
    const leader = join(dir, "leader.pid"), forked = join(dir, "forked.pid");
    stub("claude", `echo $$ > '${leader}'\n/bin/sleep 3600 &\necho $! > '${forked}'\nexec /bin/sleep 3600`);
    // A deadline long enough for a loaded runner to start the stand-in and its child before it passes.
    const detection = await detect({}, 1_500);
    expect(detection.agents.find(one => one.id === "claude")!.state).toBe("unknown");
    const pids = [leader, forked].map(file => Number(readFileSync(file, "utf8").trim()));
    expect(pids.every(pid => Number.isSafeInteger(pid) && pid > 1)).toBe(true);
    const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };
    for (let i = 0; i < 100 && pids.some(alive); i++) await new Promise(done => setTimeout(done, 20));
    expect(pids.filter(alive)).toEqual([]);
  });
});

describe("where a status command may never run, what it may be handed, and its deadline", () => {
  const marking = (folder: string, body = CLAUDE_SIGNED_IN): void => {
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "claude"), `#!/bin/sh\n: > '${join(dir, "executed")}'\n${body}\n`);
    chmodSync(join(folder, "claude"), 0o755);
  };
  const ranIt = (): boolean => existsSync(join(dir, "executed"));

  test("an executable in another registered project, first on PATH, is refused by every checker, the store read by the probe itself", async () => {
    // This worker's own database (test/setup-state.ts: TOOLROLL_DB, a throwaway): two projects registered.
    const store = openStore(process.env["TOOLROLL_DB"]!);
    const shop = join(dir, "shop"), blog = join(dir, "blog");
    mkdirSync(shop); mkdirSync(blog);
    try { store.upsertProject(shop, "shop", new Date()); store.upsertProject(blog, "blog", new Date()); } finally { store.close(); }
    marking(join(blog, "bin"));
    const env = { PATH: `${join(blog, "bin")}${delimiter}${bin}`, HOME: home };
    // The default checker names no store or database: the probe reads the one this environment names.
    expect((await createConnectionChecker({ home, env })("claude", true)).state).toBe("unverified");
    // Detection with the store in hand, and the database file only: the same.
    const again = openStore(process.env["TOOLROLL_DB"]!);
    try {
      expect((await detectAgents({ env, home, timeoutMs: SLACK_MS, store: again })).agents.find(one => one.id === "claude")!.state).toBe("unknown");
    } finally { again.close(); }
    expect((await detectAgents({ env, home, timeoutMs: SLACK_MS, databaseFile: process.env["TOOLROLL_DB"]! })).agents.find(one => one.id === "claude")!.state).toBe("unknown");
    expect(ranIt()).toBe(false);
  });

  test("a trusted launcher whose package folder others can change, or that sits in a project, is refused", async () => {
    // The package (nearest package.json) is a shared sticky folder: the folders above the launcher pass, the package doesn't.
    const pack = join(dir, "pack");
    mkdirSync(pack);
    writeFileSync(join(pack, "package.json"), "{}");
    marking(join(pack, "bin"));
    chmodSync(pack, 0o1777);
    expect((await detectAgents({ env: { PATH: join(pack, "bin"), HOME: home }, home, timeoutMs: SLACK_MS })).agents.find(one => one.id === "claude")!.state).toBe("unknown");
    chmodSync(pack, 0o755);
    expect((await detectAgents({ env: { PATH: join(pack, "bin"), HOME: home }, home, timeoutMs: SLACK_MS, untrusted: () => [pack] })).agents.find(one => one.id === "claude")!.state).toBe("unknown");
    expect(ranIt()).toBe(false);
    // The control: the same launcher, its package trusted and outside every project, runs.
    expect((await detectAgents({ env: { PATH: join(pack, "bin"), HOME: home }, home, timeoutMs: SLACK_MS })).agents.find(one => one.id === "claude")!.state).toBe("signed-in");
  });

  test("a location variable pointing into a project is left out, and the command runs in a fresh, empty folder of its own", async () => {
    const project = join(dir, "shop");
    mkdirSync(join(project, ".claude"), { recursive: true });
    const shared = join(dir, "shared-codex");
    mkdirSync(shared);
    chmodSync(shared, 0o777);
    const dump = join(dir, "seen.txt");
    stub("claude", `{ export -p; echo "PWD=$PWD"; for f in * .[!.]* ..?*; do [ -e "$f" ] && echo "NOT EMPTY: $f"; done; } > '${dump}'\n${CLAUDE_SIGNED_IN}`);
    const detection = await detectAgents({ env: { PATH: bin, HOME: home, CLAUDE_CONFIG_DIR: join(project, ".claude"), CODEX_HOME: shared, TMPDIR: tmpdir() }, home, timeoutMs: SLACK_MS, untrusted: () => [project] });
    expect(detection.agents.find(one => one.id === "claude")!.state).toBe("signed-in");
    const seen = readFileSync(dump, "utf8");
    expect(seen).not.toContain("CLAUDE_CONFIG_DIR");
    expect(seen).not.toContain("CODEX_HOME");
    expect(seen).not.toContain("NOT EMPTY");
    const cwd = /^PWD=(.*)$/m.exec(seen)![1]!;
    expect(cwd.split("/").at(-1)).toMatch(/^toolroll-status-/);
    expect(cwd).not.toBe(realpathSync(home));
    // Gone after the check.
    expect(existsSync(cwd)).toBe(false);
  });

  test("the final check before the start reads ACLs afresh: an ACL granted between the two checks refuses", async () => {
    marking(bin);
    let resolutions = 0;
    const probe = statusProbe({ env: { PATH: bin, HOME: home }, timeoutMs: SLACK_MS, aclFor: () => {
      resolutions += 1;
      const now = resolutions;
      // The first resolution's reader says no ACL anywhere; by the second, someone was granted write on the binary.
      return path => now === 1 || !path.endsWith("/claude") ? { ok: true } : { ok: false, why: "allows group:staff to change it (write)" };
    } });
    const result = await probe("claude", ["auth", "status", "--json"]);
    expect(result).toMatchObject({ code: 126, notFound: false });
    expect(resolutions).toBe(2);
    expect(ranIt()).toBe(false);
  });

  test("a refusal is late only when its own check ran out of time, not an unrelated folder's", () => {
    marking(bin);
    const other = join(dir, "other-bin"), missed: string[] = [];
    mkdirSync(other);
    // `slow` ends the path whose ACL can't be read in time.
    let slow = "/other-bin";
    const prepared = () => prepareCommand("claude", { PATH: `${bin}:${other}`, HOME: home }, [], Date.now() + 60_000, process.getuid?.(), () => path => {
      if (!path.endsWith(slow)) return { ok: true };
      missed.push(path);
      return { ok: false, why: "can't be read in time", late: true };
    });
    // The unrelated folder is only left off the PATH handed on; then the program really is swapped.
    const launch = prepared();
    if (!launch.ok) throw new Error(JSON.stringify(launch));
    expect(missed.length).toBeGreaterThan(0);
    rmSync(join(bin, "claude"));
    writeFileSync(join(other, "claude"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    symlinkSync(join(other, "claude"), join(bin, "claude"));
    slow = "/nothing";
    expect(launch.confirm()).toEqual({ ok: false, late: false });
    // The last look itself runs out of time, and so does a first look at the program.
    const again = prepared();
    if (!again.ok) throw new Error(JSON.stringify(again));
    slow = "/claude";
    expect(again.confirm()).toEqual({ ok: false, late: true });
    expect(prepared()).toMatchObject({ ok: false, late: true });
  });

  test("slow ACL reads stay inside the deadline: the whole check answers by then, and nothing runs", async () => {
    marking(bin);
    const block = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
    let given = 0;
    const probe = statusProbe({ env: { PATH: bin, HOME: home }, timeoutMs: 300, aclFor: deadline => boundedAcl(deadline, (_path, ms) => { given += ms; block(ms); return { ok: true }; }) });
    const result = await probe("claude", ["auth", "status", "--json"]);
    // What the reads were allowed, all together: each used all of its own.
    expect(given).toBeGreaterThan(0);
    expect(given).toBeLessThanOrEqual(300);
    expect(result.code === 126 || result.timedOut).toBe(true);
    expect(ranIt()).toBe(false);
  });

  test("ACL reads as slow as a busy computer's: past the 800 ms deadline the sign-in can't be concluded (unverified, never signed out); the console's background deadline answers it", async () => {
    marking(bin);
    const block = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
    // The first ACL read of each resolution takes a second (synchronous, as macOS's `ls` is), the rest answer at once.
    const slowAcl = (deadline: number) => { let first = true; return boundedAcl(deadline, (_path, ms) => { if (first) { first = false; block(Math.min(ms, 1_000)); } return { ok: true }; }); };
    const asked = async (timeoutMs?: number) => signInFacts("claude", await statusProbe({ env: { PATH: bin, HOME: home }, aclFor: slowAcl, ...(timeoutMs === undefined ? {} : { timeoutMs }) })("claude", ["auth", "status", "--json"], { timeoutMs: 5_000 })).state;
    expect(await asked()).toBe("unverified");
    expect(ranIt()).toBe(false);
    expect(await asked(BACKGROUND_STATUS_TIMEOUT_MS)).toBe("connected");
    expect(ranIt()).toBe(true);
  });
});

describe("round 3: location variables are handed on as their checked real paths, and an unreadable registry refuses", () => {
  const signedIn = (detection: AgentDetection) => detection.agents.find(one => one.id === "claude")!.state;

  test("a symlinked CLAUDE_CONFIG_DIR is handed on as its real path; one under a folder others can write, or written inside a project, is left out", async () => {
    const dump = join(dir, "seen.txt");
    stub("claude", `export -p > '${dump}'\n${CLAUDE_SIGNED_IN}`);
    const real = join(home, "claude-config");
    mkdirSync(real);
    const link = join(home, "claude-link");
    symlinkSync(real, link);
    expect(signedIn(await detectAgents({ env: { PATH: bin, HOME: home, CLAUDE_CONFIG_DIR: link }, home, timeoutMs: SLACK_MS }))).toBe("signed-in");
    let seen = readFileSync(dump, "utf8");
    expect(seen).toMatch(new RegExp(`CLAUDE_CONFIG_DIR=["']?${realpathSync(real).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}["']?$`, "m"));
    expect(seen).not.toContain("claude-link");
    // A folder owned by this user, but an ancestor others can write: left out.
    const open = join(dir, "open-parent");
    mkdirSync(join(open, "config"), { recursive: true });
    chmodSync(open, 0o777);
    await detectAgents({ env: { PATH: bin, HOME: home, CLAUDE_CONFIG_DIR: join(open, "config") }, home, timeoutMs: SLACK_MS });
    seen = readFileSync(dump, "utf8");
    expect(seen).not.toContain("CLAUDE_CONFIG_DIR");
    // Written as a path inside a project (a link there pointing out to a trusted folder): left out.
    const project = join(dir, "shop");
    mkdirSync(project);
    symlinkSync(real, join(project, "cfg"));
    await detectAgents({ env: { PATH: bin, HOME: home, CLAUDE_CONFIG_DIR: join(project, "cfg") }, home, timeoutMs: SLACK_MS, untrusted: () => [project] });
    seen = readFileSync(dump, "utf8");
    expect(seen).not.toContain("CLAUDE_CONFIG_DIR");
  });

  test("a project registry that can't be read or parsed refuses every status check", async () => {
    stub("claude", `: > '${join(dir, "executed")}'\n${CLAUDE_SIGNED_IN}`);
    const state = join(dir, "state");
    mkdirSync(state);
    const database = join(state, "orders.db");
    // No registry yet: fine.
    expect(signedIn(await detectAgents({ env: { PATH: bin, HOME: home }, home, timeoutMs: SLACK_MS, databaseFile: database }))).toBe("signed-in");
    rmSync(join(dir, "executed"));
    for (const make of [() => writeFileSync(join(state, "repos.json"), "{ not json"), () => { writeFileSync(join(state, "repos.json"), JSON.stringify({ repos: [], roots: [] })); chmodSync(join(state, "repos.json"), 0o000); }]) {
      make();
      expect(signedIn(await detectAgents({ env: { PATH: bin, HOME: home }, home, timeoutMs: SLACK_MS, databaseFile: database }))).toBe("unknown");
      expect(existsSync(join(dir, "executed"))).toBe(false);
      rmSync(join(state, "repos.json"), { force: true });
    }
  });
});

describe("the registry an install's confirm names (npmRegistryOf mirrors npm's own rule)", () => {
  const withNpmrc = (text: string | null, pkg: string) => {
    const home = mkdtempSync(join(tmpdir(), "so-npmrc-"));
    try {
      if (text !== null) writeFileSync(join(home, ".npmrc"), text);
      return npmRegistryOf(home, pkg);
    } finally { rmSync(home, { recursive: true, force: true }); }
  };
  test("no file, or only the public registry: nothing to say", () => {
    expect(withNpmrc(null, "@openai/codex")).toEqual({ url: null, unsure: false });
    expect(withNpmrc("registry=https://registry.npmjs.org/\n", "opencode-ai")).toEqual({ url: null, unsure: false });
  });
  test("the LAST unscoped registry= line wins, and only its scheme, host and path are kept", () => {
    expect(withNpmrc("registry=https://first.example/\nregistry=https://user:pw@last.example/npm/?x=1\n", "opencode-ai"))
      .toEqual({ url: "https://last.example/npm/", unsure: false });
  });
  test("for a scoped package, the scope's own @scope:registry= wins over registry=; another scope's never applies", () => {
    const text = "@openai:registry=https://scoped.example/\nregistry=https://plain.example/\n@google:registry=https://other.example/\n";
    expect(withNpmrc(text, "@openai/codex")).toEqual({ url: "https://scoped.example/", unsure: false });
    expect(withNpmrc(text, "@qwen-code/qwen-code")).toEqual({ url: "https://plain.example/", unsure: false });
    expect(withNpmrc(text, "opencode-ai")).toEqual({ url: "https://plain.example/", unsure: false });
    expect(withNpmrc("@openai:registry=https://a.example/\n@openai:registry=https://b.example/\n", "@openai/codex")).toEqual({ url: "https://b.example/", unsure: false });
  });
  test("what it can't follow says so instead of naming a wrong registry: ${…}, a non-URL, an unreadable key", () => {
    expect(withNpmrc("registry=${MY_REGISTRY}\n", "opencode-ai")).toEqual({ url: null, unsure: true });
    expect(withNpmrc("registry=https://npm.example/${TEAM}/\n", "opencode-ai")).toEqual({ url: null, unsure: true });
    expect(withNpmrc("registry=not a url\n", "opencode-ai")).toEqual({ url: null, unsure: true });
    expect(withNpmrc("registry=file:///etc/\n", "opencode-ai")).toEqual({ url: null, unsure: true });
    expect(withNpmrc("Registry=https://odd.example/\n", "opencode-ai")).toEqual({ url: null, unsure: true });
    // A token line is never read as a registry, and never makes it unsure.
    expect(withNpmrc("//npm.example/:_authToken=secret\nregistry=https://npm.example/\n", "opencode-ai")).toEqual({ url: "https://npm.example/", unsure: false });
  });
});

test("setup text names a real model where Toolroll knows one; the only placeholder is a check's <model>, and the words beside it say what goes there", () => {
  for (const [id, setup] of Object.entries(AGENT_SETUP)) {
    for (const words of [setup.install, setup.signIn, setup.key, setup.note]) expect(words ?? "", id).not.toMatch(/<[a-z]+>/);
    expect((setup.check ?? "").replace(/ --model <model>$/, ""), id).not.toMatch(/<[a-z]+>/);
  }
  const opencode: DetectedAgent = { id: "opencode", name: "OpenCode", state: "signed-in", how: null, signIn: null, ready: false, next: null };
  const unchecked = agentUsesOf(opencode, [opencode], { acpChatModels: () => null }).chat;
  expect([unchecked.fix, unchecked.reason]).toEqual(["toolroll agents check opencode --model <model>", "Check OpenCode once on this computer before you chat with it. Pick one of its models."]);
  expect(AGENT_SETUP.antigravity.check).toBe("toolroll agents check antigravity --model gemini-4-neon");
  expect(AGENT_SETUP.opencode.check).toBe("toolroll agents check opencode --model <model>");
  const next = (id: "antigravity" | "grok") => withNext({ id, name: id, state: "signed-in", how: "login file", signIn: null, ready: false, next: null }, null, () => false).next;
  expect(next("antigravity")).toBe("To give it tasks, check it once: run `toolroll agents check antigravity --model gemini-4-neon`.");
  expect(next("grok")).toBe("To give it tasks, check it once: run `toolroll agents check grok --model <model>`. Pick one of its models.");
});

test("a task waiting for a missing agent names it as people know it, with its exact install command", () => {
  expect(notInstalledWords("gemini")).toEqual({ title: "Gemini isn't installed", sentence: "Gemini isn't installed on this computer: run `npm install -g @google/gemini-cli`, and the task starts by itself." });
  expect(notInstalledWords("openrouter")?.sentence).toBe("OpenRouter runs through Codex, which isn't installed on this computer: run `npm install -g @openai/codex`, and the task starts by itself.");
  expect(notInstalledWords("claude")?.title).toBe("Claude Code isn't installed");
  // Gemini is the agent; Antigravity is named only as the CLI to install.
  expect(notInstalledWords("antigravity")).toEqual({ title: "Gemini isn't installed", sentence: "Gemini isn't installed on this computer: install the Antigravity CLI (`agy`), and the task starts by itself." });
  expect(notInstalledWords("nobody")).toBeNull();
});

describe("what each agent can be used for (GET /engine/agents chat and build), worked out per agent", () => {
  const row = (id: DetectedAgentId, state: DetectedState, signIn: string | null = null): DetectedAgent => ({ id, name: id, state, how: null, signIn, ready: false, next: null });
  const uses = (agent: DetectedAgent, others: DetectedAgent[] = [], acp: Partial<Record<string, readonly string[]>> = {}) =>
    agentUsesOf(agent, [agent, ...others], { acpModels: provider => acp[provider] ?? null, acpChatModels: provider => acp[provider] ?? null, openRouterChatModels: () => [{ id: "example/model" }] });
  const short = (use: { ready: boolean; supported: boolean; mark: string | null; fix: string | null }) => [use.supported, use.ready, use.mark, use.fix];

  test.each([
    // [agent, its state, other rows, ACP checks, chat, build]
    ["claude signed in", row("claude", "signed-in"), [], {}, [true, true, null, null], [true, true, null, null]],
    ["claude not installed", row("claude", "not-installed"), [], {}, [true, false, "not installed", "npm install -g @anthropic-ai/claude-code"], [true, false, "not installed", "npm install -g @anthropic-ai/claude-code"]],
    ["codex signed out", row("codex", "signed-out", "codex login"), [], {}, [true, false, "sign in", "codex login"], [true, false, "sign in", "codex login"]],
    ["pi signed in: chats and builds", row("pi", "signed-in"), [], {}, [true, true, null, null], [true, true, null, null]],
    // Pi chats and builds both use the saved sign-ins in its default folder.
    ["pi on an environment key: sign in for chats and builds", { ...row("pi", "signed-in"), how: "API key" }, [], {}, [true, false, "sign in", AGENT_SETUP.pi.signIn], [true, false, "sign in", AGENT_SETUP.pi.signIn]],
    ["pi on an custom folder: sign in for chats and builds", { ...row("pi", "signed-in"), how: "custom folder" }, [], {}, [true, false, "sign in", AGENT_SETUP.pi.signIn], [true, false, "sign in", AGENT_SETUP.pi.signIn]],
    // An ACP agent chats as it builds: once checked here, with models it offered (acp-chat.ts admits it at every turn).
    ["an ACP agent not checked", row("opencode", "signed-in"), [], {}, [true, false, "check it first", AGENT_SETUP.opencode.check], [true, false, "check it first", AGENT_SETUP.opencode.check]],
    ["an ACP agent checked with no models", row("opencode", "signed-in"), [], { opencode: [] }, [true, false, "check it first", AGENT_SETUP.opencode.check], [true, false, "check it first", AGENT_SETUP.opencode.check]],
    ["an ACP agent checked with models", row("opencode", "unknown"), [], { opencode: ["openrouter/x"] }, [true, true, null, null], [true, true, null, null]],
    ["an ACP agent signed out, checked", row("grok", "signed-out", "grok login"), [], { grok: ["grok-5"] }, [true, false, "sign in", "grok login"], [true, false, "sign in", "grok login"]],
    ["an ACP agent not installed", row("kiro", "not-installed"), [], { kiro: ["k"] }, [true, false, "not installed", AGENT_SETUP.kiro.install], [true, false, "not installed", AGENT_SETUP.kiro.install]],
    // Gemini chat runs on agy (the antigravity install); Gemini builds on the Gemini CLI: each judged on its own install.
    // Before its check here it chats in agy's own sandbox: ready, with the way to Toolroll's sandbox and project tools.
    ["gemini: agy signed in, Gemini CLI missing", row("gemini", "not-installed"), [row("antigravity", "signed-in")], {}, [true, true, "chat only", null], [true, false, "not installed", "npm install -g @google/gemini-cli"]],
    ["gemini: agy signed out", row("gemini", "signed-in"), [row("antigravity", "signed-out", "agy login")], {}, [true, false, "sign in", "agy login"], [true, true, null, null]],
    ["gemini: agy missing", row("gemini", "signed-in"), [row("antigravity", "not-installed")], {}, [true, false, "not installed", null], [true, true, null, null]],
    // One Gemini in a chat picker: agy over ACP is how a Gemini chat runs once checked, never a second entry; it builds.
    ["antigravity checked: chats as Gemini, not listed itself", row("antigravity", "signed-in"), [], { antigravity: ["gemini-4-neon"] }, [false, false, null, null], [true, true, null, null]],
    ["antigravity not checked: not listed for chat either", row("antigravity", "signed-in"), [], {}, [false, false, null, null], [true, false, "check it first", AGENT_SETUP.antigravity.check]],
    ["gemini checked, project unknown: neutral hint", row("gemini", "signed-in"), [row("antigravity", "signed-in")], { antigravity: ["gemini-4-neon"] }, [true, true, "project tools", null], [true, true, null, null]],
    // OpenRouter chats are Codex on the shared key: Codex missing says so with its install; the key missing, with the fix.
    ["openrouter without Codex", row("openrouter", "not-installed"), [], {}, [true, false, "not installed", "npm install -g @openai/codex"], [true, false, "not set up", "toolroll keys set openrouter < key.txt"]],
    ["openrouter without its key", row("openrouter", "not-installed"), [row("codex", "signed-in")], {}, [true, false, "add a key", "toolroll keys set openrouter < key.txt"], [true, false, "not set up", "toolroll keys set openrouter < key.txt"]],
    ["openrouter with Codex and its key", row("openrouter", "signed-in"), [row("codex", "signed-out")], {}, [true, true, null, null], [true, true, null, null]],
  ] as const)("%s", (_name, agent, others, acp, chat, build) => {
    const got = uses(agent, [...others], acp);
    expect(short(got.chat)).toEqual(chat);
    expect(short(got.build)).toEqual(build);
    // Never unready without a reason; a ready one has a reason only beside its mark (a better way to run it).
    for (const use of [got.chat, got.build]) expect(use.reason !== null).toBe(!use.ready || use.mark !== null);
  });

  test("OpenRouter needs a tool-capable catalog before chatting; Gemini warns about local services", () => {
    const router = row("openrouter", "signed-in");
    expect(agentUsesOf(router, [router, row("codex", "signed-in")], { openRouterChatModels: () => [] }).chat).toMatchObject({ ready: false, mark: "load models" });
    expect(agentUsesOf(row("gemini", "signed-in"), [row("antigravity", "signed-in")], { geminiLocalServices: false }).chat).toMatchObject({ ready: true, mark: "tools need local services", reason: expect.stringContaining("local services") });
  });

  test("Pi signed in with no model chosen in Pi isn't ready to chat, and says how to pick one", () => {
    const pi = { ...row("pi", "signed-in"), how: "login file" };
    expect(agentUsesOf(pi, [pi], { piChatModels: () => [] }).chat).toMatchObject({ ready: false, mark: "pick a model", reason: expect.stringContaining("/model"), fix: "pi" });
    expect(agentUsesOf(pi, [pi], { piChatModels: () => [{ id: "anthropic/claude-sonnet-4" }] }).chat).toMatchObject({ ready: true });
  });

  test("the roles each may fill: an ACP agent and Pi build and repair only, Gemini doesn't review", () => {
    const roles = (id: DetectedAgentId) => uses(row(id, "signed-in")).build.roles;
    expect(roles("claude")).toEqual(["plan", "build", "repair", "review"]);
    expect(roles("openrouter")).toEqual(["plan", "build", "repair", "review"]);
    expect(roles("gemini")).toEqual(["plan", "build", "repair"]);
    expect(roles("antigravity")).toEqual(["build", "repair"]);
    expect(roles("droid")).toEqual(["build", "repair"]);
    expect(roles("pi")).toEqual(["build", "repair"]);
  });

  test("chat is offered exactly for the agents Direct Chat runs, and the read keeps every agent under its exact id", () => {
    // Direct Chat's own agents each run on a detected install; every ACP agent chats through its check instead.
    expect(Object.keys(DIRECT_CHAT_RUNS_ON).sort()).toEqual([...DIRECT_CHAT_PROVIDERS, "openrouter"].sort());
    const detection: AgentDetection = { agents: [row("gemini", "signed-in"), row("antigravity", "signed-in"), row("pi", "signed-out", "pi /login")], firstTask: null, routed: null, checkedAt: new Date(0).toISOString(), tookMs: 1 };
    // Checked for builds on some runner, but not on this computer: antigravity doesn't chat yet.
    const read = agentsReadSchema.parse(agentsReadOf(detection, "full", null, null, { acpModels: () => ["gemini-4-neon"], acpChatModels: () => null }));
    expect(read.agents.map(one => [one.id, one.chat?.ready, one.build?.ready])).toEqual([["gemini", true, true], ["antigravity", false, true], ["pi", false, false]]);
    // One Gemini for chat whether or not agy is checked here: the `gemini` row, never `antigravity` (a build id still).
    for (const acpChatModels of [() => null, () => ["gemini-4-neon"]]) {
      const listed = agentsReadSchema.parse(agentsReadOf(detection, "full", null, null, { acpModels: () => ["gemini-4-neon"], acpChatModels }));
      expect(listed.agents.filter(one => one.chat?.supported).map(one => one.id)).toEqual(["gemini", "pi"]);
      expect(listed.agents.filter(one => one.build?.supported).map(one => one.id)).toEqual(["gemini", "antigravity", "pi"]);
    }
    expect(read.agents.find(one => one.id === "pi")?.build).toMatchObject({ supported: true, mark: "sign in", roles: ["build", "repair"] });
    expect(read.agents.find(one => one.id === "pi")?.chat).toMatchObject({ mark: "sign in", fix: "pi /login" });
    // The summary view still names no agent.
    expect(agentsReadOf(detection, "summary").agents).toEqual([]);
  });
});
