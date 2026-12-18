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
import { mkdirSync, readFileSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { join } from "node:path";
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
export async function runChatTurn(specPath: string, out: (line: Line) => void = line => { writeSync(1, `${JSON.stringify({ acpTurn: 1, ...line })}\n`); }): Promise<number> {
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
  const turn = spec, name = NAMES[turn.provider];
  const storeOpenOpts = turn.disableCheckpointer === true ? { walCheckpoint: { disabled: true } } : undefined;
  // If the host died between spawning this wrapper and saving its pid, save it ourselves before starting anything.
  // Recovery keeps a reserved turn with no process identity occupied until this handoff is resolved.
  if (turn.tools !== null) {
    const opened = openStoreNoMigrate(turn.databaseFile, storeOpenOpts);
    if (!opened.ok) { out({ kind: "failed", message: "Toolroll couldn't open this turn's process record. Nothing was started." }); return 1; }
    try {
      opened.store.transact(() => {
        const row = opened.store.handle.prepare("SELECT t.pid FROM direct_chat_turn t JOIN direct_chat_custody c ON c.turn_id = t.id WHERE t.id = ? AND c.settled_at IS NULL").get(turn.tools!.turnId);
        if (row === undefined) throw new Error("This turn's process record is no longer open. Nothing was started.");
        if (row["pid"] === null) {
          const identity = lookupProcessSpawn(defaultCustodyIO(), process.pid);
          if (identity.startIdentity === null || identity.pgid !== identity.pid) throw new Error("Toolroll couldn't identify this turn's process. Nothing was started.");
          opened.store.handle.prepare("UPDATE direct_chat_turn SET pid = ?, pgid = ?, start_identity = ? WHERE id = ? AND pid IS NULL").run(identity.pid, identity.pgid, identity.startIdentity, turn.tools!.turnId);
        }
      });
    } catch (error) { out({ kind: "failed", message: error instanceof Error ? error.message : String(error) }); return 1; }
    finally { opened.store.close(); }
  }
  const ownedPath = `${specPath.replace(/\.chat\.json$/, "")}.owned.json`;
  const pi = piSignInOf(turn);
  let proxy: EgressProxy | null = null, tools: ToolLaunchArgs | null = null, child: ChildProcess | null = null, stopping = false;
  const end = async (line: Line | null, code: number, provenGone = false): Promise<number> => {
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
    const pid = child?.pid;
    if (pid === undefined) return;
    try { process.kill(-pid, "SIGTERM"); } catch {}
    setTimeout(() => { try { process.kill(-pid, "SIGKILL"); } catch {} }, STOP_GRACE_MS).unref();
  };
  process.on("SIGTERM", onStop);
  process.on("SIGINT", onStop);
  if (turn.notice !== null) out({ kind: "notice", text: turn.notice });
  if (turn.network !== null) {
    try { proxy = await startEgressProxy(turn.network.open ? { hosts: [], open: true } : { hosts: turn.network.hosts }); }
    catch { return end({ kind: "failed", message: "The chat's network proxy couldn't be started, so nothing was started." }, 1); }
  }
  if (stopping) return end(null, 0);
  const prepared = await turnToolsOf(turn, turn.provider as DirectChatProvider, turn.fence !== null);
  if (prepared !== null && "refused" in prepared) return end({ kind: "failed", message: prepared.refused }, 1);
  tools = prepared;
  if (tools?.computerUse && (!hasRetentionWriter(turn.provider) || turn.sessionId !== null || !turn.temp)) {
    return end({ kind: "failed", message: "This chat needs a fresh private session to view a window." }, 1);
  }
  if (tools?.computerUse && (!turn.fence || !proxy || !turn.network || turn.network.open)) {
    return end({ kind: "failed", message: "Computer use needs a sandbox and a list of allowed network hosts." }, 1);
  }
  // Noted beside what the host already knows it owns, so a turn killed from here on leaves nothing behind it.
  if (tools?.privateDir !== undefined) { try { writeFileSync(ownedPath, JSON.stringify({ ...turn.owned, tools: tools.privateDir }), { mode: 0o600 }); } catch {} }
  if (stopping) return end(null, 0);
  const argv = directChatCapArgs(turn.provider, buildProviderCommand({ provider: turn.provider, modelId: turn.model, effort: turn.effort, prompt: turn.prompt, sessionId: turn.sessionId, fenced: turn.fence !== null, ...(tools === null ? {} : { toolArgv: tools.argv }) }), turn.capMicrousd);
  if (argv === null) return end({ kind: "failed", message: `${name} can't hold the spending cap this chat needs, so nothing was started.` }, 1);
  const env: Record<string, string> = withoutLeadTokenEnv({ ...turn.env, ...secrets, ...tools?.env, ...(turn.home === null ? {} : chatHomeEnv(turn.home.kind, turn.home.dir)) });
  if (tools?.computerUse && turn.provider !== "claude") {
    if (!turn.home || turn.home.kind !== turn.provider || !turn.temp) return end({ kind: "failed", message: "The private chat folder is unavailable." }, 1);
    const dir = join(turn.temp, "view-home");
    try {
      mkdirSync(dir, { mode: 0o700 });
      seedCodexHome(dir, turn.provider === "codex" ? turn.home.dir : null);
      env.CODEX_HOME = dir;
    } catch { return end({ kind: "failed", message: "The private chat folder is unavailable." }, 1); }
  }
  let launch: { file: string; args: string[]; env: Record<string, string> };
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
    return end({ kind: "failed", message: `The chat's sandbox couldn't start ${name}: ${error instanceof Error ? error.message : String(error)}` }, 1);
  }
  if (stopping) return end(null, 0);
  // The agent in a process group of its own, its output into pipes this process copies to the turn's log.
  const started = await new Promise<{ code: number | null; error: string | null; pgid: number | null }>(done => {
    let spawned: ChildProcess;
    try { spawned = spawn("/bin/sh", ["-c", 'IFS= read -r turn_gate || exit 125; [ "$turn_gate" = start ] || exit 125; exec "$@"', "toolroll-chat-gate", launch.file, ...launch.args], { cwd: turn.cwd, env: withoutLeadTokenEnv({ ...env, ...launch.env }), detached: true, stdio: ["pipe", "pipe", "pipe"] }); }
    catch (error) { done({ code: null, error: error instanceof Error ? error.message : String(error), pgid: null }); return; }
    child = spawned;
    if (tools?.computerUse) {
      spawned.stdout?.on("data", logWriter(turn.provider, line => { writeSync(1, line); }));
      spawned.stderr?.resume();
    } else {
      spawned.stdout?.on("data", (chunk: Buffer) => { try { writeSync(1, chunk); } catch {} });
      spawned.stderr?.on("data", (chunk: Buffer) => { try { writeSync(2, chunk); } catch {} });
    }
    let exitCode: number | null = null, finished = false, identityError: string | null = null;
    const finish = (error: string | null) => { if (finished) return; finished = true; done({ code: exitCode, error: identityError ?? error, pgid: spawned.pid ?? null }); };
    spawned.on("error", error => { if (spawned.pid === undefined) finish(error.message); });
    spawned.on("exit", (code, signal) => {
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
    try {
      if (spawned.pid === undefined || turn.tools === null) throw new Error("the agent has no process record");
      const identity = lookupProcessSpawn(defaultCustodyIO(), spawned.pid);
      if (identity.startIdentity === null || identity.pgid !== identity.pid) throw new Error("the agent's process couldn't be identified");
      const opened = openStoreNoMigrate(turn.databaseFile, storeOpenOpts);
      if (!opened.ok) throw new Error("the agent's process record couldn't be opened");
      try {
        const wrote = opened.store.handle.prepare("UPDATE direct_chat_custody SET agent_pid = ?, agent_pgid = ?, agent_start = ? WHERE turn_id = ? AND agent_pid IS NULL AND settled_at IS NULL")
          .run(identity.pid, identity.pgid, identity.startIdentity, turn.tools.turnId);
        if (Number(wrote.changes) !== 1) throw new Error("the agent's process record changed");
      } finally { opened.store.close(); }
      if (stopping) spawned.stdin?.end(); else spawned.stdin?.end("start\n");
    } catch (error) {
      identityError = error instanceof Error ? error.message : String(error);
      spawned.stdin?.end();
      if (spawned.pid !== undefined) { try { process.kill(-spawned.pid, "SIGKILL"); } catch {} }
    }
  });
  if (started.error !== null) return end({ kind: "failed", message: `Couldn't start ${name}: ${started.error}` }, 1);
  // Keep resources and custody until the whole agent group is gone, even if its leader already closed its output.
  const io = defaultCustodyIO();
  const gone = () => {
    const rows = io.table();
    return started.pgid !== null && (rows === null ? groupGone(started.pgid) : !rows.some(r => r.pgid === started.pgid && !r.zombie));
  };
  if (!gone()) await new Promise<void>(done => {
    const timer = setInterval(() => { if (gone()) { clearInterval(timer); done(); } }, 50);
  });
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
