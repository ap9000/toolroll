import { permittedSecret, secretLog, secretScrubber } from "./secret-request.js";
import { turboProject } from "../turbo.js";
import { turboChannel, initError, channelError } from "./turbo-channel.js";
import { hasRetentionWriter, logWriter } from "../computer-use/retention.js";
/**
 * `toolroll internal chat-turn --spec <file>`: one Direct Chat turn with Claude, Codex, OpenRouter (Codex on the
 * OpenRouter key), Pi or Gemini (`agy -p`), as its own detached process, the way an ACP agent's turn is (acp-turn.ts).
 * The host (direct-host.ts) establishes the agent's credential, makes the turn's fence plan and writes the spec; this
 * process owns everything the turn holds from then on — its network proxy, its temp and skills folders, its project
 * tools (their broker, launch folder and sign-ins, prepared here: chat-tools.ts) and the carry-back of a renewed Pi
 * sign-in — so the console can restart under it, and it removes them when the agent and everything it left are gone.
 *
 * The agent itself runs inside its builders' fence (fence.ts directChatCliFence: Codex with its own sandbox off, as a Mac
 * build runs it; Codex and Pi signed in from the chat's own folder, chat-home.ts), its process group its own. Its output
 * reaches the turn's log through this process: the agent writes into pipes, never into a file inside the Direct Chat
 * folder its fence denies (a node CLI looks at its standard streams as it starts, and the fence refuses that look at a
 * denied file). A stop (SIGTERM from the host) is passed to the agent's group, then, after a moment, the group is ended.
 * `agy -p` runs in the Antigravity CLI's own sandbox (macOS can't nest one inside another): no fence of Toolroll's.
 */
import { tempEnv } from "../temp-env.js";
import { spawn, type ChildProcess } from "node:child_process";
import { appendFileSync, realpathSync, mkdirSync, readFileSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import { computerNetwork, type FenceGrants } from "../agent-fence.js";
import { proxyEnv, startEgressProxy, type EgressProxy, type LoopbackMode } from "../egress.js";
import { ACP_PIPES_AFTER_EXIT_MS, confined } from "../exec.js";
import { withoutLeadTokenEnv } from "../names.js";
import { openStoreNoMigrate } from "../store.js";
import { defaultCustodyIO, lookupProcessSpawn } from "./custody.js";
import { carryBackPiRenewal } from "../pi-build.js";
import type { ToolLaunchArgs } from "../project-tools.js";
import { removeAcpTurnOwned } from "./acp-chat.js";
import { turnToolsOf } from "./acp-turn.js";
import { directChatCapArgs } from "./chat-spend.js";
import { seedCodexHome, chatHomeEnv, type ChatHomeKind } from "./chat-home.js";
import { withChatTools } from "./fence.js";
import { buildProviderCommand, type DirectChatProvider } from "./providers.js";

/** How long a stopped agent has to leave before its group is ended (the host's own grace is longer). */
const STOP_GRACE_MS = 2_500;
/** How long to hold Claude's stdin after background tasks empty with no new turn starting. */
const CLAUDE_EMPTY_GRACE_MS = 10_000;
/** Hard ceiling on holding an idle Claude turn open past its last stdout/stderr output. */
const CLAUDE_IDLE_MAX_MS = 30 * 60_000;
const MAX_CLAUDE_OBSERVER_LINE_BYTES = 8 * 1024 * 1024;

export type ChatTurnOptions = {
  /** Override the empty-background-list stdin grace (ms) in tests. */
  emptyGraceMs?: number;
  clock?: () => Date;
  signal?: AbortSignal;
  /** Test-only process identity for a stand-in on hosts where the process table is unavailable. */
  spawnedIdentity?: (pid: number) => ReturnType<typeof lookupProcessSpawn>;
  /** Override the max idle hold duration (ms) in tests. */
  idleMaxMs?: number;
  /** @internal Test seams for proving concurrent proxy/tools startup and refusal cleanup. */
  startProxy?: typeof startEgressProxy;
  prepareTools?: typeof turnToolsOf;
};

/** Debug-only startup timing line behind TOOLROLL_CHAT_TIMING=1: integer ms per step, never any content or paths. */
function appendWrapperTiming(specPath: string, fields: Record<string, string | number>): void {
  if (process.env["TOOLROLL_CHAT_TIMING"] !== "1") return;
  try {
    const dir = dirname(specPath);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const line = `${new Date().toISOString()} ${Object.entries(fields).map(([k, v]) => `${k}=${v}`).join(" ")}\n`;
    appendFileSync(join(dir, "timing.log"), line, { mode: 0o600 });
  } catch {}
}

/** Encodes one Claude `--input-format stream-json` user message as a single newline-terminated JSON line. */
export function encodeClaudeStreamPrompt(prompt: string): string {
  const payload = JSON.stringify({
    type: "user",
    message: { role: "user", content: [{ type: "text", text: prompt }] },
  }).replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");
  return `${payload}\n`;
}

export type ChatTurnProvider = "claude" | "codex" | "openrouter" | "pi" | "gemini";
const NAMES: Readonly<Record<ChatTurnProvider, string>> = { claude: "Claude", codex: "Codex", openrouter: "Codex", pi: "Pi", gemini: "Gemini" };

/** What the host hands one turn (a 0600 file in the turn's own folder, read once and removed by the turn). Never a key:
 * a key rides this process's own environment under a name listed in `secretEnv`, and moves to the agent's alone. */
export type ChatTurnSpec = {
  version: 1;
  provider: ChatTurnProvider;
  /** The agent's CLI, as the host located it. */
  binary: string;
  /** The model the turn launches and bills (chat-spend.ts directChatLaunchModel / the Pi pin). */
  model: string;
  effort: string | null;
  prompt: string;
  /** The agent's own session to resume, or null for a fresh one. */
  sessionId: string | null;
  /** The per-run cap a paid turn must hold (chat-spend.ts directChatCapArgs), or null. */
  capMicrousd: number | null;
  /** The chat's isolated clone (realpath). */
  cwd: string;
  env: Record<string, string>;
  secretEnv: string[];
  requestedName?: string;
  /** The turn's fence (fence.ts directChatCliFence), less its network; null: none of Toolroll's (`agy -p`, or an
   * unconfined agent an instance operator allowed where no OS fence exists). */
  fence: { fence: string[]; fenceGrants: FenceGrants } | null;
  network: { open: boolean; hosts: string[]; loopback: LoopbackMode } | null;
  socketRoots: string[];
  /** The fence's temp folder (the agent's TMPDIR), when it has one. */
  temp: string | null;
  /** The chat's own provider folder (chat-home.ts), written by the host for this turn, and the person's home (Pi's
   * renewal goes back there). */
  home: { kind: ChatHomeKind; dir: string; personHome: string } | null;
  tools: { turnId: string; threadId: string; person: string; repo: string } | null;
  untrusted: string[];
  databaseFile: string;
  /** When true, an external owner (`toolroll-engine`) owns WAL checkpointing; keep Node's checkpointer off. */
  disableCheckpointer?: boolean;
  stateRoot: string;
  owned: { temp: string; skills: string | null; tools?: string | null };
  notice: string | null;
};

const isText = (v: unknown): v is string => typeof v === "string";
const isTexts = (v: unknown): v is string[] => Array.isArray(v) && v.every(isText);
const isRecord = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
const nullOr = <T>(v: unknown, is: (x: unknown) => x is T): boolean => v === null || is(v);

/** A spec read strictly: anything the host never writes reads as null. */
export function chatTurnSpecFrom(raw: unknown): ChatTurnSpec | null {
  if (!isRecord(raw) || raw["version"] !== 1) return null;
  const s = raw;
  if (!isText(s["provider"]) || !Object.hasOwn(NAMES, s["provider"]) || !isText(s["binary"]) || !isText(s["model"]) || !nullOr(s["effort"], isText) || !isText(s["prompt"]) || !nullOr(s["sessionId"], isText)) return null;
  if (!(s["capMicrousd"] === null || (typeof s["capMicrousd"] === "number" && Number.isSafeInteger(s["capMicrousd"]))) || !isText(s["cwd"])) return null;
  if (!isRecord(s["env"]) || !Object.values(s["env"]).every(isText) || !isTexts(s["secretEnv"])) return null;
  const fence = s["fence"], net = s["network"], home = s["home"], tools = s["tools"], owned = s["owned"];
  if (!(fence === null || (isRecord(fence) && isTexts(fence["fence"]) && isRecord(fence["fenceGrants"])))) return null;
  if (!(net === null || (isRecord(net) && typeof net["open"] === "boolean" && isTexts(net["hosts"]) && isText(net["loopback"])))) return null;
  if ((fence === null) !== (net === null) || !isTexts(s["socketRoots"]) || !nullOr(s["temp"], isText)) return null;
  if (!(home === null || (isRecord(home) && (home["kind"] === "codex" || home["kind"] === "openrouter" || home["kind"] === "pi") && isText(home["dir"]) && isText(home["personHome"])))) return null;
  if (!(tools === null || (isRecord(tools) && isText(tools["turnId"]) && isText(tools["threadId"]) && isText(tools["person"]) && isText(tools["repo"]))) || !isTexts(s["untrusted"])) return null;
  if (!isText(s["databaseFile"]) || !isText(s["stateRoot"])) return null;
  if (!(s["disableCheckpointer"] === undefined || typeof s["disableCheckpointer"] === "boolean")) return null;
  if (!isRecord(owned) || !isText(owned["temp"]) || !nullOr(owned["skills"], isText) || !(owned["tools"] === undefined || nullOr(owned["tools"], isText)) || !nullOr(s["notice"], isText)) return null;
  return s as unknown as ChatTurnSpec;
}

type Line = Record<string, unknown>;

/** Whether nothing of a process group is left (a group id can't be reused while any member lives). */
function groupGone(pgid: number): boolean {
  try { process.kill(-pgid, 0); return false; } catch (error) { return (error as NodeJS.ErrnoException).code === "ESRCH"; }
}

/** The Pi sign-in this turn's folder holds as the host wrote it, read before the agent starts: what a renewal it brings
 * back must be a renewal of. */
function piSignInOf(spec: ChatTurnSpec): { provider: string; copied: unknown } | null {
  if (spec.home?.kind !== "pi") return null;
  const at = spec.model.indexOf("/");
  if (at <= 0) return null;
  const provider = spec.model.slice(0, at);
  try {
    const auth = JSON.parse(readFileSync(join(spec.home.dir, "auth.json"), "utf8")) as Record<string, unknown>;
    return Object.hasOwn(auth, provider) ? { provider, copied: auth[provider] } : null;
  } catch { return null; }
}

/** The turn itself: from the spec to the agent's last byte and everything it held removed. Returns the exit code. */
export async function runChatTurn(
  specPath: string,
  out: (line: Line) => void = line => { writeSync(1, `${JSON.stringify({ acpTurn: 1, ...line })}\n`); },
  opts?: ChatTurnOptions,
): Promise<number> {
  const tStart = performance.now();
  let spec: ChatTurnSpec | null = null;
  try { spec = chatTurnSpecFrom(JSON.parse(readFileSync(specPath, "utf8")) as unknown); } catch { spec = null; }
  // Read once: the spec carries the prompt, and nothing reads it again.
  try { rmSync(specPath, { force: true }); } catch {}
  if (spec === null) { out({ kind: "failed", message: "Toolroll couldn't read this turn's setup, so the agent didn't start." }); return 1; }
  if (spec.provider === "openrouter" && spec.fence === null) {
    for (const name of spec.secretEnv) delete process.env[name];
    out({ kind: "failed", message: "OpenRouter needs Toolroll's sandbox on this computer. Nothing was started." }); return 1;
  }
  // A key handed for this turn moves from this process's environment to the agent's alone, after the fence check.
  const secrets: Record<string, string> = {};
  for (const name of spec.secretEnv) { const value = process.env[name]; delete process.env[name]; if (value !== undefined && value !== "") secrets[name] = value; }
  const requested = secrets["TOOLROLL_TURN_VALUE"];
  delete secrets["TOOLROLL_TURN_VALUE"];
  if (requested !== undefined || spec.requestedName !== undefined) {
    if (!requested || !spec.fence || typeof spec.requestedName !== "string" || !permittedSecret(spec.requestedName)
      || (spec.provider !== "claude" && spec.provider !== "codex") || Object.hasOwn(spec.env, spec.requestedName)) {
      out({ kind: "failed", message: "This chat can’t receive that variable. Nothing started." });
      return 1;
    }
    secrets[spec.requestedName] = requested;
    const emit = out, scrub = secretScrubber(requested);
    out = line => emit(line["kind"] === "failed" ? { ...line, message: scrub(String(line["message"])) } : line);
  }
  const turn = spec, name = NAMES[turn.provider];
  const storeOpenOpts = turn.disableCheckpointer === true ? { walCheckpoint: { disabled: true } } : undefined;
  let custodyMs = 0, proxyMs = 0, toolsMs = 0, parallelMs = 0, confineMs = 0, spawnMs = 0, gateMs = 0;
  let timingLogged = false;
  const emitTiming = (outcome: "started" | "refused" | "error") => {
    if (timingLogged) return;
    timingLogged = true;
    appendWrapperTiming(specPath, {
      phase: "wrapper",
      turn: turn.tools?.turnId ?? "none",
      provider: turn.provider,
      outcome,
      custody_ms: custodyMs,
      proxy_ms: proxyMs,
      tools_ms: toolsMs,
      parallel_ms: parallelMs,
      confine_ms: confineMs,
      spawn_ms: spawnMs,
      gate_ms: gateMs,
      total_ms: Math.round(performance.now() - tStart),
    });
  };
  // If the host died between spawning this wrapper and saving its pid, save it ourselves before starting anything.
  // Recovery keeps a reserved turn with no process identity occupied until this handoff is resolved.
  let turbo = false;
  if (turn.tools !== null) {
    const tCustody = performance.now();
    const opened = openStoreNoMigrate(turn.databaseFile, storeOpenOpts);
    if (!opened.ok) { custodyMs = Math.round(performance.now() - tCustody); emitTiming("error"); out({ kind: "failed", message: "Toolroll couldn't open this turn's process record. Nothing was started." }); return 1; }
    try {
      const owner = turn.tools;
      const record = opened.store.handle.prepare(`SELECT t.pid, h.repo, h.clone_path FROM direct_chat_turn t JOIN direct_chat_custody c ON c.turn_id=t.id
        JOIN direct_chat_thread h ON h.id=t.thread_id WHERE t.id=? AND h.id=? AND h.owner=? AND h.repo=? AND h.archived_at IS NULL AND c.settled_at IS NULL`);
      const readRecord = () => record.get(owner.turnId, owner.threadId, owner.person, owner.repo);
      const initial = readRecord();
      const identity = initial?.["pid"] === null ? lookupProcessSpawn(defaultCustodyIO(), process.pid) : null;
      // Resolve without holding the writer. Only the launch mode read inside the transaction decides if this is required.
      const clonePath = initial?.["clone_path"];
      let resolved: string | null = null;
      if (turn.provider === "claude" && typeof clonePath === "string") {
        try { resolved = realpathSync.native(clonePath); } catch { /* A folder that can't be resolved never matches, so the turn is refused below. */ }
      }
      opened.store.transact(() => {
        const row = readRecord();
        if (row === undefined) throw new Error("This turn's process record is no longer open. Nothing was started.");
        turbo = turn.provider === "claude" && turboProject(opened.store, String(row["repo"])).enabled;
        // The permission channel is fixed at launch. Keep its mode with this turn across host restarts.
        if (turn.provider === "claude") opened.store.setServiceCursor("turbo-turn:" + owner.turnId, Number(turbo), opts?.clock?.() ?? new Date());
        if (turbo) {
          if (row["clone_path"] !== clonePath || resolved !== turn.cwd) throw Error(initError);
        }
        if (row["pid"] === null) {
          if (!identity || identity.startIdentity === null || identity.pgid !== identity.pid) throw new Error("Toolroll couldn't identify this turn's process. Nothing was started.");
          opened.store.handle.prepare("UPDATE direct_chat_turn SET pid = ?, pgid = ?, start_identity = ? WHERE id = ? AND pid IS NULL").run(identity.pid, identity.pgid, identity.startIdentity, owner.turnId);
        }
      });
    } catch (error) { custodyMs = Math.round(performance.now() - tCustody); emitTiming("error"); out({ kind: "failed", message: error instanceof Error ? error.message : String(error) }); return 1; }
    finally { opened.store.close(); }
    custodyMs = Math.round(performance.now() - tCustody);
  }
  const ownedPath = `${specPath.replace(/\.chat\.json$/, "")}.owned.json`;
  const pi = piSignInOf(turn);
  const emptyGraceMs = opts?.emptyGraceMs ?? CLAUDE_EMPTY_GRACE_MS;
  const idleMaxMs = opts?.idleMaxMs ?? CLAUDE_IDLE_MAX_MS;
  let proxy: EgressProxy | null = null, tools: ToolLaunchArgs | null = null, child: ChildProcess | null = null, stopping = false;
  let stopHook: (() => void) | null = null;
  let stopKillTimer: ReturnType<typeof setTimeout> | null = null;
  const end = async (line: Line | null, code: number, provenGone = false): Promise<number> => {
    opts?.signal?.removeEventListener("abort", onStop);
    process.off("SIGTERM", onStop);
    process.off("SIGINT", onStop);
    if (stopKillTimer !== null) { clearTimeout(stopKillTimer); stopKillTimer = null; }
    // Its tools first: the broker closes and the turn's own sign-ins are revoked before anything else goes.
    const failures: string[] = [];
    try { tools?.cleanup(); } catch (error) { failures.push(error instanceof Error ? error.message : String(error)); }
    try { await proxy?.close(); } catch (error) { failures.push(error instanceof Error ? error.message : String(error)); }
    if (failures.length > 0) {
      // Leave the ownership note for recovery. A resource still listening keeps this wrapper alive and the home busy.
      out({ kind: "failed", message: `Toolroll couldn't finish closing this turn's sandbox: ${failures.join("; ")}` });
      return 1;
    }
    // A renewed Pi sign-in goes back only once nothing of the agent is left to change it.
    if (provenGone && pi !== null && turn.home !== null) { try { carryBackPiRenewal(pi.provider, pi.copied, turn.home.dir, turn.home.personHome); } catch {} }
    removeAcpTurnOwned(turn.owned, turn.stateRoot);
    // The ownership note goes last: once it is gone, nothing of this turn is left for the host to remove.
    try { rmSync(ownedPath, { force: true }); } catch {}
    if (line !== null) out(line);
    return code;
  };
  const onStop = () => {
    if (stopping) return;
    stopping = true;
    stopHook?.();
    const pid = child?.pid;
    if (pid === undefined) return;
    try { process.kill(-pid, "SIGTERM"); } catch {}
    // guard: bound grace period before force-killing a stopped agent process group
    stopKillTimer = setTimeout(() => { try { process.kill(-pid, "SIGKILL"); } catch {} }, STOP_GRACE_MS);
    stopKillTimer.unref();
  };
  process.on("SIGTERM", onStop);
  opts?.signal?.addEventListener("abort", onStop, { once: true });
  process.on("SIGINT", onStop);
  if (turn.notice !== null) out({ kind: "notice", text: turn.notice });
  // Start the egress proxy and project-tools broker concurrently: neither depends on the other, and whichever succeeds
  // is always assigned before checking failures so `end(...)` cleanly revokes tools and closes the proxy on any refusal.
  const startProxyFn = opts?.startProxy ?? startEgressProxy;
  const prepareToolsFn = opts?.prepareTools ?? turnToolsOf;
  const tParallel = performance.now();
  const tProxy = performance.now();
  const proxyPromise = turn.network !== null
    ? startProxyFn(turn.network.open ? { hosts: [], open: true } : { hosts: turn.network.hosts }).finally(() => { proxyMs = Math.round(performance.now() - tProxy); })
    : Promise.resolve(null);
  const tTools = performance.now();
  // A successful broker write ends the process group. Only the settled turn can be answered.
  const park = !turbo && turn.fence && (turn.provider === "claude" || turn.provider === "codex") ? onStop : undefined;
  const toolsPromise = prepareToolsFn(turn, turn.provider as DirectChatProvider, turn.fence !== null, park, turn.requestedName).finally(() => { toolsMs = Math.round(performance.now() - tTools); });
  const [proxySettled, toolsSettled] = await Promise.allSettled([proxyPromise, toolsPromise]);
  parallelMs = Math.round(performance.now() - tParallel);
  if (proxySettled.status === "fulfilled") proxy = proxySettled.value;
  if (toolsSettled.status === "fulfilled" && toolsSettled.value !== null && !("refused" in toolsSettled.value)) tools = toolsSettled.value;
  if (proxySettled.status === "rejected") {
    emitTiming("error");
    return end({ kind: "failed", message: "The chat's network proxy couldn't be started, so nothing was started." }, 1);
  }
  if (stopping) { emitTiming("refused"); return end(null, 0); }
  if (toolsSettled.status === "rejected") {
    emitTiming("error");
    return end({ kind: "failed", message: toolsSettled.reason instanceof Error ? toolsSettled.reason.message : String(toolsSettled.reason) }, 1);
  }
  const prepared = toolsSettled.value;
  if (prepared !== null && "refused" in prepared) { emitTiming("refused"); return end({ kind: "failed", message: prepared.refused }, 1); }
  if (tools?.computerUse && (!hasRetentionWriter(turn.provider) || turn.sessionId !== null || !turn.temp)) {
    emitTiming("refused");
    return end({ kind: "failed", message: "This chat needs a fresh private session to view a window." }, 1);
  }
  if (tools?.computerUse && (!turn.fence || !proxy || !turn.network || turn.network.open)) {
    emitTiming("refused");
    return end({ kind: "failed", message: "Computer use needs a sandbox and a list of allowed network hosts." }, 1);
  }
  // Noted beside what the host already knows it owns, so a turn killed from here on leaves nothing behind it.
  if (tools?.privateDir !== undefined) { try { writeFileSync(ownedPath, JSON.stringify({ ...turn.owned, tools: tools.privateDir }), { mode: 0o600 }); } catch {} }
  if (stopping) { emitTiming("refused"); return end(null, 0); }
  const useClaudeStdin = turn.provider === "claude";
  const argv = directChatCapArgs(turn.provider, buildProviderCommand({ turbo, provider: turn.provider, modelId: turn.model, effort: turn.effort, prompt: turn.prompt, sessionId: turn.sessionId, fenced: turn.fence !== null, ...(useClaudeStdin ? { stdinPrompt: true } : {}), ...(tools === null ? {} : { toolArgv: tools.argv }) }), turn.capMicrousd);
  if (argv === null) { emitTiming("refused"); return end({ kind: "failed", message: `${name} can't hold the spending cap this chat needs, so nothing was started.` }, 1); }
  if (requested) {
    if (tools?.computerUse || turbo) return end({ kind: "failed", message: "The chat mode changed. Nothing started." }, 1);
    if (turn.provider === "claude") argv.push("--no-session-persistence");
    else argv.splice(turn.sessionId ? 3 : 1, 0, "--ephemeral");
  }
  const env: Record<string, string> = withoutLeadTokenEnv({ ...turn.env, ...secrets, ...tools?.env, ...(turn.home === null ? {} : chatHomeEnv(turn.home.kind, turn.home.dir)) });
  if (tools?.computerUse && turn.provider !== "claude") {
    if (!turn.home || turn.home.kind !== turn.provider || !turn.temp) { emitTiming("refused"); return end({ kind: "failed", message: "The private chat folder is unavailable." }, 1); }
    const dir = join(turn.temp, "view-home");
    try {
      mkdirSync(dir, { mode: 0o700 });
      seedCodexHome(dir, turn.provider === "codex" ? turn.home.dir : null);
      env.CODEX_HOME = dir;
    } catch { emitTiming("error"); return end({ kind: "failed", message: "The private chat folder is unavailable." }, 1); }
  }
  let launch: { file: string; args: string[]; env: Record<string, string> };
  const tConfine = performance.now();
  try {
    if (turn.fence === null || proxy === null || turn.network === null) launch = { file: turn.binary, args: argv, env: {} };
    else {
      const loopback = tools?.computerUse ? "proxy-only" : turn.network.loopback;
      const network = tools?.computerUse
        ? computerNetwork({ mode: turn.network.open ? "open" : "allowlist" }, proxy, tools.brokerPort!, turn.socketRoots)
        : { mode: "allowlist" as const, proxyPort: proxy.port, brokerPorts: [], loopback, socketRoots: turn.socketRoots, token: proxy.secret };
      const fenceGrants = withChatTools({ ...turn.fence.fenceGrants, network }, tools);
      tools?.bindComputerNetwork?.(fenceGrants.network);
      Object.assign(env, proxyEnv(proxy, loopback), turn.temp === null ? {} : { ...tempEnv(turn.temp), CLAUDE_CODE_TMPDIR: turn.temp });
      launch = confined(turn.binary, argv, { fence: turn.fence.fence, fenceGrants, confinement: "required", cwd: turn.cwd, ...(turn.temp === null ? {} : { temp: turn.temp }) });
    }
  } catch (error) {
    confineMs = Math.round(performance.now() - tConfine);
    emitTiming("error");
    return end({ kind: "failed", message: `The chat's sandbox couldn't start ${name}: ${error instanceof Error ? error.message : String(error)}` }, 1);
  }
  confineMs = Math.round(performance.now() - tConfine);
  if (stopping) { emitTiming("refused"); return end(null, 0); }
  // The agent in a process group of its own, its output into pipes this process copies to the turn's log.
  const started = await new Promise<{ code: number | null; error: string | null; pgid: number | null }>(done => {
    let spawned: ChildProcess;
    const tSpawn = performance.now();
    try { spawned = spawn("/bin/sh", ["-c", 'IFS= read -r turn_gate || exit 125; [ "$turn_gate" = start ] || exit 125; exec "$@"', "toolroll-chat-gate", launch.file, ...launch.args], { cwd: turn.cwd, env: withoutLeadTokenEnv({ ...env, ...launch.env, ...(turbo ? { CLAUDE_BASH_MAINTAIN_PROJECT_WORKING_DIR: "1" } : {}) }), detached: true, stdio: ["pipe", "pipe", "pipe"] }); }
    catch (error) { spawnMs = Math.round(performance.now() - tSpawn); emitTiming("error"); done({ code: null, error: error instanceof Error ? error.message : String(error), pgid: null }); return; }
    spawnMs = Math.round(performance.now() - tSpawn);
    child = spawned;
    let channel: ReturnType<typeof turboChannel> | undefined;
    const writeFiltered = tools?.computerUse ? logWriter(turn.provider, line => { writeSync(1, line); }) : (chunk: Buffer) => { writeSync(1, chunk); };
    let stdinClosed = false;
    let pendingBgTasks = 0;
    let awaitingBgFollowUp = false;
    let emptyGraceTimer: ReturnType<typeof setTimeout> | null = null;
    let idleTimer: ReturnType<typeof setTimeout> | null = null;
    const clearEmptyGrace = () => { if (emptyGraceTimer !== null) { clearTimeout(emptyGraceTimer); emptyGraceTimer = null; } };
    const clearIdleTimer = () => { if (idleTimer !== null) { clearTimeout(idleTimer); idleTimer = null; } };
    const closeStdin = () => {
      clearEmptyGrace();
      if (stdinClosed) return;
      stdinClosed = true;
      try { spawned.stdin?.end(); } catch {}
    };
    const scheduleEmptyGrace = () => {
      clearEmptyGrace();
      if (stdinClosed || stopping || channel?.pending()) return;
      // guard: bound waiting for Claude to start a follow-up turn after background tasks empty
      emptyGraceTimer = setTimeout(() => { emptyGraceTimer = null; closeStdin(); }, emptyGraceMs);
      emptyGraceTimer.unref();
    };
    const resetIdleTimer = () => {
      if (!useClaudeStdin || stopping) return;
      clearIdleTimer();
      if (channel?.pending()) { clearEmptyGrace(); return; }
      // guard: bound maximum idle time without output on an open Claude stream-json turn
      idleTimer = setTimeout(() => {
        idleTimer = null;
        closeStdin();
        const pid = spawned.pid;
        if (pid !== undefined) {
          try { process.kill(-pid, "SIGTERM"); } catch {}
          // guard: bound grace period before force-killing an idle-timed-out agent group
          stopKillTimer = setTimeout(() => { try { process.kill(-pid, "SIGKILL"); } catch {} }, STOP_GRACE_MS);
          stopKillTimer.unref();
        }
      }, idleMaxMs);
      idleTimer.unref();
    };
    const closeChannel = () => { try { channel?.close(); } catch { identityError = channelError; } };
    const fail = (message: string) => { identityError = message; onStop(); };
    stopHook = () => { clearIdleTimer(); closeStdin(); closeChannel(); };
    let lineChunks: Buffer[] = [], lineBytes = 0, skipLine = false;
    const observeClaudeLine = (line: string) => {
      const trimmed = line.trim();
      if (trimmed === "") return;
      let parsed: unknown;
      try { parsed = JSON.parse(trimmed); } catch { return; }
      if (!isRecord(parsed)) return;
      const type = typeof parsed["type"] === "string" ? parsed["type"] : "";
      if (turbo) {
        if (type.startsWith("control_")) { channel?.handle(parsed); return; }
        if (!channel?.ready() && type === "result") { fail(initError); return; }
        try { writeFiltered(Buffer.from(line + "\n")); } catch { fail(channelError); return; }
      }
      if (type === "system" && parsed["subtype"] === "background_tasks_changed") {
        const tasks = Array.isArray(parsed["tasks"]) ? parsed["tasks"] : [];
        pendingBgTasks = tasks.length;
        if (pendingBgTasks > 0) clearEmptyGrace();
        else if (awaitingBgFollowUp) scheduleEmptyGrace();
        return;
      }
      if (type === "result") {
        clearEmptyGrace();
        if (pendingBgTasks > 0 && parsed["is_error"] !== true) awaitingBgFollowUp = true;
        else { awaitingBgFollowUp = false; closeStdin(); }
        return;
      }
      if (awaitingBgFollowUp && (type === "assistant" || type === "stream_event" || type === "user")) {
        awaitingBgFollowUp = false;
        clearEmptyGrace();
      }
    };
    const feedClaudeStdout = (chunk: Buffer) => {
      let start = 0;
      for (;;) {
        const nl = chunk.indexOf(0x0a, start);
        if (nl < 0) {
          if (!skipLine && start < chunk.length) {
            const tail = chunk.subarray(start);
            if (lineBytes + tail.length > MAX_CLAUDE_OBSERVER_LINE_BYTES) { lineChunks = []; lineBytes = 0; skipLine = true; if (turbo) fail(channelError); }
            else { lineChunks.push(Buffer.from(tail)); lineBytes += tail.length; }
          }
          return;
        }
        if (!skipLine) {
          const piece = chunk.subarray(start, nl);
          if (lineBytes + piece.length <= MAX_CLAUDE_OBSERVER_LINE_BYTES) {
            const line = lineChunks.length === 0 ? piece.toString("utf8") : Buffer.concat([...lineChunks, piece]).toString("utf8");
            observeClaudeLine(line);
          } else if (turbo) fail(channelError);
        }
        lineChunks = []; lineBytes = 0; skipLine = false;
        start = nl + 1;
      }
    };
    const onStdoutChunk = (chunk: Buffer) => {
      if (useClaudeStdin) { resetIdleTimer(); feedClaudeStdout(chunk); }
    };
    if (requested) {
      const filtered = secretLog(requested, line => { writeSync(1, line); });
      spawned.stdout?.on("data", (chunk: Buffer) => { onStdoutChunk(chunk); filtered(chunk); });
      spawned.stderr?.on("data", () => { if (useClaudeStdin) resetIdleTimer(); });
    } else if (turbo) {
      spawned.stdout?.on("data", onStdoutChunk);
      spawned.stderr?.on("data", (chunk: Buffer) => { resetIdleTimer(); if (!tools?.computerUse) { try { writeSync(2, chunk); } catch {} } });
    } else if (tools?.computerUse) {
      const writeLog = logWriter(turn.provider, line => { writeSync(1, line); });
      spawned.stdout?.on("data", (chunk: Buffer) => { onStdoutChunk(chunk); writeLog(chunk); });
      spawned.stderr?.on("data", () => { if (useClaudeStdin) resetIdleTimer(); });
    } else {
      spawned.stdout?.on("data", (chunk: Buffer) => { onStdoutChunk(chunk); try { writeSync(1, chunk); } catch {} });
      spawned.stderr?.on("data", (chunk: Buffer) => { if (useClaudeStdin) resetIdleTimer(); try { writeSync(2, chunk); } catch {} });
    }
    let exitCode: number | null = null, finished = false, identityError: string | null = null;
    const finish = (error: string | null) => {
      if (finished) return;
      finished = true;
      if (channel && !channel.ready() && !stopping) identityError = initError;
      closeChannel();
      clearEmptyGrace();
      clearIdleTimer();
      stopHook = null;
      done({ code: exitCode, error: identityError ?? error, pgid: spawned.pid ?? null });
    };
    spawned.on("error", error => { if (spawned.pid === undefined) finish(error.message); });
    spawned.on("exit", (code, signal) => {
      clearEmptyGrace();
      clearIdleTimer();
      exitCode = code ?? (signal === null ? 1 : 128);
      // Whatever it left in its own group ends with it; a stray still holding its pipes is cut off shortly after.
      if (spawned.pid !== undefined) { try { process.kill(-spawned.pid, "SIGKILL"); } catch {} }
      // guard: bound how long a stray in another group may hold the agent's pipes once the agent itself is gone
      setTimeout(() => { for (const pipe of [spawned.stdout, spawned.stderr]) { try { pipe?.destroy(); } catch {} } finish(null); }, ACP_PIPES_AFTER_EXIT_MS).unref();
    });
    spawned.on("close", () => finish(null));
    // The fixed shell waits on our pipe. Persist its identity before opening that gate; exec keeps its pid and group.
    // If the wrapper dies first, EOF shuts the gate without running the agent.
    spawned.stdin?.on("error", () => {});
    const tGate = performance.now();
    try {
      if (spawned.pid === undefined || turn.tools === null) throw new Error("the agent has no process record");
      const identity = opts?.spawnedIdentity?.(spawned.pid) ?? lookupProcessSpawn(defaultCustodyIO(), spawned.pid);
      if (identity.startIdentity === null || identity.pgid !== identity.pid) throw new Error("the agent's process couldn't be identified");
      const opened = openStoreNoMigrate(turn.databaseFile, storeOpenOpts);
      if (!opened.ok) throw new Error("the agent's process record couldn't be opened");
      try {
        const wrote = opened.store.handle.prepare("UPDATE direct_chat_custody SET agent_pid = ?, agent_pgid = ?, agent_start = ? WHERE turn_id = ? AND agent_pid IS NULL AND settled_at IS NULL")
          .run(identity.pid, identity.pgid, identity.startIdentity, turn.tools.turnId);
        if (Number(wrote.changes) !== 1) throw new Error("the agent's process record changed");
      } finally { opened.store.close(); }
      gateMs = Math.round(performance.now() - tGate);
      if (stopping) { emitTiming("refused"); closeStdin(); }
      else if (useClaudeStdin) {
        emitTiming("started");
        resetIdleTimer();
        if (turbo) {
          const connection = openStoreNoMigrate(turn.databaseFile, storeOpenOpts);
          if (!connection.ok) throw Error(initError);
          channel = turboChannel(connection.store, turn.tools, turn.cwd, opts?.clock ?? (() => new Date()),
            frame => { spawned.stdin?.write(JSON.stringify(frame) + "\n"); },
            () => { spawned.stdin?.write(encodeClaudeStreamPrompt(turn.prompt)); }, resetIdleTimer, fail);
          spawned.stdin?.write("start\n");
          channel.start();
        } else spawned.stdin?.write(`start\n${encodeClaudeStreamPrompt(turn.prompt)}`);
      } else {
        emitTiming("started");
        spawned.stdin?.end("start\n");
      }
    } catch (error) {
      gateMs = Math.round(performance.now() - tGate);
      emitTiming("error");
      identityError = error instanceof Error ? error.message : String(error);
      closeStdin();
      if (spawned.pid !== undefined) { try { process.kill(-spawned.pid, "SIGKILL"); } catch {} }
    }
  });
  const failed = started.error === null ? null : { kind: "failed" as const, message: `Couldn't start ${name}: ${started.error}` };
  if (failed !== null && started.pgid === null) return end(failed, 1);
  // Keep resources and custody until the whole agent group is gone, even if its leader already closed its output.
  const io = defaultCustodyIO();
  const gone = () => {
    const rows = io.table();
    return started.pgid !== null && (rows === null ? groupGone(started.pgid) : !rows.some(r => r.pgid === started.pgid && !r.zombie));
  };
  if (!gone()) await new Promise<void>(done => {
    const timer = setInterval(() => { if (gone()) { clearInterval(timer); done(); } }, 50);
  });
  if (failed !== null) return end(failed, 1);
  const provenGone = gone();
  // A person's stop ends the turn with no words of its own: the host settles it as stopped.
  return end(null, stopping ? 0 : (started.code ?? 1), provenGone);
}

/** The command: `toolroll internal chat-turn --spec <file>`. */
export async function runChatTurnCommand(args: readonly string[]): Promise<number> {
  const at = args.indexOf("--spec"), spec = at >= 0 ? args[at + 1] : undefined;
  if (spec === undefined || spec === "" || args.length !== 2) {
    writeSync(2, "usage: toolroll internal chat-turn --spec <file> (started by Direct Chat, not by hand)\n");
    return 2;
  }
  return runChatTurn(spec);
}
