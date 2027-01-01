#!/usr/bin/env node
/**
 * The command.
 *
 * `toolroll` with no arguments reads the repositories below the working
 * directory and prints what is in flight. It writes nothing, starts nothing,
 * and asks nothing. Everything it knows comes from git and from the operator's
 * own filesystem.
 *
 * `--json` exists because half the intended audience is an agent, and an agent
 * should not have to parse a column layout.
 */

import { existsSync, lstatSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { configPath, loadRepos } from "./repos.js";
import { personPath, startPrograms } from "./program-folders.js";
import { addedWords, admitProject, commandLineActor, consoleRunning, proveProjectRoot, registryBeside, releaseProject, type AdmissionActor } from "./project-admission.js";
import { addedQuickChecks, quickCheckLines } from "./quick-checks-cli.js";
import type { QuickSuggestion } from "./quick-checks.js";
import { envValue } from "./names.js";
import { CAPABILITIES, ENVELOPE_VERSION, capturedEnvelope, onEnvelopeCaptured, resetCapturedEnvelope } from "./envelope.js";
// Every envelope is checked against its command's schema (logged, never refused), then serialized unchanged.
import { checkedEnvelopeJson as envelopeJson } from "./contracts/cli.js";
import {
  applyClaudeCodeInstall,
  applyInstall,
  contextBlock,
  defaultClaudeCodeSkillDir,
  planClaudeCodeInstall,
  planInstall,
} from "./skills.js";
import { GUIDES, guideNamed } from "./guides.js";
import { parseGithubRepo, previewGithubRepo, cloneGithubRepo, isLargeRepo } from "./onboard.js";
import { run as execRun } from "./exec.js";
import { isBareInvocation, runQuickStart, type QuickStartSeams } from "./quick-start.js";
import { easyStartApplies, easyStartArgs } from "./easy-start-args.js";
import { underAgent } from "./prompt.js";
import { COMMAND_GUIDE, SURFACE_NOTES, SURFACE_SCHEMA_VERSION } from "./surface.js";
import { centralProfile, hasCentralProfile, maybeRunConnectCommand, probeTerminalConnection, saveCentralBinding, type ConnectOptions } from "./connect-cli.js";
import { removedCommand, removedMessage } from "./deprecations.js";
import { maybeRunRemoteCommand, type RemoteExecOptions } from "./remote-exec.js";
import { discover, inspectAll, type RepoSnapshot } from "./discover.js";
import { readPulls } from "./pulls.js";
import {
  detectGraphs,
  chooseBackend,
  setupOptions,
  LABELS as GRAPH_LABELS,
  type BackendKind,
} from "./graph.js";
import { openStore, openStoreReadOnly, databasePath, type Store } from "./store.js";
import type { UpdateCliDeps } from "./toolroll-update-cli.js";
import type { ReleaseCliDeps } from "./release-cli.js";
import type { BackendGrant } from "./grant.js";
import type { OperateOptions } from "./operate.js";
import { renderReport, renderPulls, renderGraph, type PullGroup, type RemoteMap } from "./render.js";
import { DEFAULT_MAX_DEPTH } from "./scan.js";
import { CARD_HELP, configHelp, FLOWS_HELP, GROK_HELP, HANDOFF_HELP, HELP, INTERNALS_HELP, LEAD_HELP, MODELS_HELP, REPOS_HELP, SCAN_HELP, VIEW_HELP } from "./cli-help.js";
import { GROK_ALLOWED_ROOTS, grokRequestedFromArgv } from "./grok.js";
import { withTaskAlias } from "./task-aliases.js";
import { OPERATE_COMMANDS } from "./operate-commands.js";
import { quickAnswer } from "./cli-fast.js";
import {
  BIN_NAME,
  chooseTarget,
  planLink,
  applyLink,
  planUnlink,
  applyUnlink,
} from "./link.js";

export type CliOptions = {
  roots: string[];
  /** The positional tokens exactly as typed, index-aligned with `roots` —
   * kept because a resolved absolute path can no longer say whether the
   * operator typed a bare word that might have been a command. */
  rawRoots: string[];
  /** Whether roots came from the command line, as opposed to the default. */
  rootsGiven: boolean;
  maxDepth: number;
  json: boolean;
  includeHidden: boolean;
  /** Report everything discoverable, ignoring the enrolled list. */
  all: boolean;
  dirty: boolean;
  /** Skip the network entirely: branches only, no pull requests or issues. */
  local: boolean;
  help: boolean;
};

export type ParseResult = { options: CliOptions } | { error: string };

type Write = (line: string) => void;

const USAGE_EXIT = 2;

/** The queue's commands live in operate.ts, the largest module graph here: loaded when one of them runs, not before. */
async function runOperate(command: string, argv: readonly string[], write: Write, options: OperateOptions): Promise<number> {
  const operate = await import("./operate.js");
  return operate.runOperate(command, argv, write, options);
}

/** The top-level usage text (cli-help.ts), re-exported where it always lived. */
export { HELP };

export function parseArgs(argv: readonly string[]): ParseResult {
  const roots: string[] = [];
  const rawRoots: string[] = [];
  const options: CliOptions = {
    roots: [],
    rawRoots: [],
    rootsGiven: false,
    maxDepth: DEFAULT_MAX_DEPTH,
    json: false,
    includeHidden: false,
    all: false,
    dirty: false,
    local: false,
    help: false,
  };

  for (let index = 0; index < argv.length; index++) {
    const argument = argv[index] as string;

    if (argument === "--json") {
      options.json = true;
    } else if (argument === "--hidden") {
      options.includeHidden = true;
    } else if (argument === "--all") {
      options.all = true;
    } else if (argument === "--dirty") {
      options.dirty = true;
    } else if (argument === "--local") {
      options.local = true;
    } else if (argument === "--help" || argument === "-h") {
      options.help = true;
    } else if (argument === "--depth") {
      const depth = Number(argv[++index]);
      if (!Number.isInteger(depth) || depth < 0) {
        return { error: "--depth needs a whole number, for example `--depth 8`" };
      }
      options.maxDepth = depth;
    } else if (argument.startsWith("-")) {
      return { error: `unknown option ${argument} — try \`toolroll --help\`` };
    } else {
      roots.push(resolve(argument));
      rawRoots.push(argument);
    }
  }

  return {
    options: {
      ...options,
      roots: roots.length > 0 ? roots : [process.cwd()],
      rawRoots,
      rootsGiven: roots.length > 0,
    },
  };
}

/** The commands that operate the queue rather than report on the world (operate-commands.ts names them). */
export { OPERATE_COMMANDS };

/** binSource exists so tests can exercise linking without depending on a build. */
export type MainOptions = {
  binSource?: string;
  operate?: OperateOptions;
  connect?: ConnectOptions;
  /** Injected by tests: the remote CLI's profile, fetch and output streams (defaults to `connect`'s profile seams). */
  remote?: RemoteExecOptions;
  /** Injected by tests: the gh-facing halves of `repos add-from-github` —
   * the verb's parsing, gating, and enrollment are what CLI tests prove;
   * gh itself is proved by onboard.test.ts. */
  onboard?: { preview?: typeof previewGithubRepo; clone?: typeof cloneGithubRepo };
  update?: UpdateCliDeps;
  release?: ReleaseCliDeps;
  /** Injected by tests: how `toolroll view` reads and changes the workbench's look (view-tools.ts). */
  viewRunner?: import("./view-tools.js").ViewRunner;
  /** Tests: bare `toolroll` in a repository (quick-start.ts) — its repository, agent check, proofs and actions. */
  quickStart?: Partial<QuickStartSeams>;
  /** Tests: bare `toolroll` at a person's terminal (easy-start.ts) — the terminal and agent checks, and its seams. */
  easyStart?: { terminal?: boolean; underAgent?: boolean; seams?: Partial<import("./easy-start.js").EasyStartSeams> };
  /** Tests: `toolroll demo` — the terminal and agent checks, the browser it opens, and when it stops (instead of Ctrl-C). */
  demo?: { terminal?: boolean; underAgent?: boolean; opener?: import("./sign-in-page.js").SignInOpener; stop?: Promise<void> };
};

/**
 * Strip `-o <file>` / `--output <file>` before dispatch. The flag belongs to
 * the entry point, not to any one command: after the command runs, whatever
 * envelope it serialized is copied to the file, so an agent reads its answer
 * from a path instead of scraping a terminal. Requires `--json`, because the
 * file receives the machine envelope and nothing else does.
 */
export function extractOutputFlag(
  argv: readonly string[],
): { args: string[]; outputFile?: string } | { error: string } {
  const args: string[] = [];
  let outputFile: string | undefined;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "-o" || arg === "--output") {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith("-")) {
        return { error: `${arg} takes a file path` };
      }
      outputFile = value;
      i += 1;
      continue;
    }
    args.push(arg as string);
  }
  return { args, ...(outputFile === undefined ? {} : { outputFile }) };
}

export async function main(
  argv: readonly string[],
  write: Write = line => console.log(line),
  mainOptions: MainOptions = {},
): Promise<number> {
  // A Direct Chat turn with an ACP agent, started detached by the console (agent-thread/acp-turn.ts); not for people.
  if (argv[0] === "internal" && argv[1] === "acp-turn") return (await import("./agent-thread/acp-turn.js")).runAcpTurnCommand(argv.slice(2));
  // A Direct Chat turn with Claude, Codex, OpenRouter, Pi or Gemini (agy), started detached by the console
  // (agent-thread/chat-turn.ts): it owns the turn's sandbox, network, tools and sign-in copy; not for people.
  if (argv[0] === "internal" && argv[1] === "chat-turn") return (await import("./agent-thread/chat-turn.js")).runChatTurnCommand(argv.slice(2));
  // A detached per-run agent host (run-host.ts): owns the agent's stdio, egress proxy and timeouts so updates never kill live runs.
  if (argv[0] === "internal" && argv[1] === "run-host") return (await import("./run-host.js")).runHostCommand(argv.slice(2));
  if (argv[0]?.startsWith("board.")) argv = ["board", argv[0].slice(6), ...argv.slice(1)];
  if (argv[0] === "board") return (await import("./crew/cli.js")).crewCommand(argv.slice(1), write);
  const quick = quickAnswer(argv);
  if (quick !== null) {
    write(quick);
    return 0;
  }
  const extracted = extractOutputFlag(argv);
  if ("error" in extracted) {
    write(extracted.error);
    return USAGE_EXIT;
  }
  const { args, outputFile } = extracted;
  if (outputFile !== undefined && !args.includes("--json")) {
    write("-o requires --json — the output file receives the machine envelope");
    return USAGE_EXIT;
  }

  // A new API token is shown once, on screen: never saved to a file by the entry point.
  if (outputFile !== undefined && args.find(one => !one.startsWith("-")) === "tokens") {
    write("-o isn't used with tokens: a new token is shown once, never saved to a file");
    return USAGE_EXIT;
  }

  resetCapturedEnvelope();

  // Long-running commands (serve, up) emit their ONE envelope at startup,
  // when its URL is useful — so -o is preflighted BEFORE dispatch (an
  // unwritable target refuses up front) and written the moment the
  // envelope is captured, through a hook that never throws into the
  // command (arc 2 findings 23/30).
  const firstWord = args.find(one => !one.startsWith("-"));
  const earlyFlush = outputFile !== undefined && (firstWord === "serve" || firstWord === "up");
  let earlyFlushProblem: string | null = null;
  if (earlyFlush && outputFile !== undefined) {
    try {
      const existing = lstatSync(outputFile, { throwIfNoEntry: false });
      if (existing !== undefined) {
        if (!existing.isFile()) {
          write(`-o refuses ${outputFile}: not a regular file`);
          return USAGE_EXIT;
        }
        unlinkSync(outputFile);
      }
      writeFileSync(outputFile, "", { mode: 0o600, flag: "wx" });
    } catch (error) {
      write(`-o could not prepare ${outputFile}: ${String((error as Error).message ?? error)}`);
      return USAGE_EXIT;
    }
    onEnvelopeCaptured(body => {
      try {
        writeFileSync(outputFile, `${body}\n`, { mode: 0o600 });
      } catch (error) {
        earlyFlushProblem = String((error as Error).message ?? error);
      }
    });
  }

  let code: number;
  try {
    code = await dispatch(args, write, mainOptions);
  } finally {
    if (earlyFlush) onEnvelopeCaptured(null);
  }
  if (earlyFlushProblem !== null) {
    process.stderr.write(`-o could not write ${outputFile}: ${earlyFlushProblem}\n`);
    return code === 0 ? 1 : code;
  }

  if (outputFile !== undefined && !earlyFlush) {
    const captured = capturedEnvelope();
    if (captured !== null) {
      // Envelopes can carry one-time credentials (runner register, approver
      // add), so the file is written 0600 and never through a symlink or
      // onto a non-regular target (Codex M5-M8 audit, IV-8).
      try {
        const existing = lstatSync(outputFile, { throwIfNoEntry: false });
        if (existing !== undefined) {
          if (!existing.isFile()) {
            write(`-o refuses ${outputFile}: not a regular file`);
            return USAGE_EXIT;
          }
          unlinkSync(outputFile);
        }
        writeFileSync(outputFile, `${captured}\n`, { mode: 0o600, flag: "wx" });
      } catch (error) {
        write(`-o could not write ${outputFile}: ${String((error as Error).message ?? error)}`);
        return 1;
      }
    }
  }
  return code;
}

/** What every former `toolroll routine …` command says now (v115; kept for this release only). */
export const ROUTINES_MOVED = "Routines are now scheduled flows: see `toolroll flows list` (your routines were moved there).";

function routinesMoved(argv: readonly string[], write: Write): number {
  write(argv.includes("--json") ? envelopeJson({ ok: true, command: "routine", message: ROUTINES_MOVED }) : ROUTINES_MOVED);
  return 0;
}

async function dispatch(
  argv: readonly string[],
  write: Write,
  mainOptions: MainOptions,
): Promise<number> {
  // People's names for task commands (task send-back, retry, recheck) are the commands they name, before anything else.
  argv = withTaskAlias(argv);
  // Grok Bot (`--as grok` or `TOOLROLL_AS=grok`): confine BEFORE any remote/connect/non-operate door runs.
  const grokReq = grokRequestedFromArgv(argv, process.env);
  if (grokReq.requested) {
    const json = argv.includes("--json");
    const root = argv[0] ?? "";
    if (grokReq.conflict !== undefined) {
      write(json ? envelopeJson({ ok: false, command: root || "grok", reason: "grok-forbidden", message: grokReq.conflict }) : grokReq.conflict);
      return 3;
    }
    if (!GROK_ALLOWED_ROOTS.has(root)) {
      const message = `Grok Bot cannot run \`toolroll ${root || "(scan)"}\`. Approvals, acceptance, closing findings, releases, settings, terminals, spending, and secrets require a person.`;
      write(json ? envelopeJson({ ok: false, command: root || "scan", reason: "grok-forbidden", message }) : message);
      return 3;
    }
  }
  // v115: routines became scheduled flows. Every old `routine …` invocation answers with one line pointing there —
  // hidden from help and the contract, before anything remote or local opens, changing nothing.
  if (argv[0] === "routine") return routinesMoved(argv, write);
  // D5: the central team CLI and native sessions are gone; each old invocation says so and changes nothing.
  const connectOptions = mainOptions.connect ?? mainOptions.remote;
  const removed = removedCommand(argv, () => hasCentralProfile(connectOptions ?? {}));
  if (removed !== null) {
    const message = removedMessage(removed.named, removed.kind);
    write(argv.includes("--json") ? envelopeJson({ ok: false, command: removed.named, reason: "removed", message }) : message);
    return 2;
  }
  // A saved API token sends commands marked remote to the central server, before anything local opens.
  // Command families below load when their command runs, so one command never pays for the others.
  if (argv[0] === 'health') return (await import("./health-cli.js")).runHealthCommand(argv.slice(1), write, mainOptions.connect ?? mainOptions.remote);
  // The machine and agent commands, listed apart so top-level help stays about the work (each still runs by name).
  if (argv[0] === 'internals' && argv.slice(1).every(arg => arg === '--help' || arg === '-h')) { write(INTERNALS_HELP); return 0; }
  // This computer's own service, read here and never on a central server.
  if (argv[0] === 'doctor') return (await import("./doctor.js")).runDoctorCommand(argv.slice(1), write);
  if (argv[0] === "host") {
    const database = mainOptions.operate?.databaseFile ?? databasePath(process.env, homedir());
    return (await import("./remote-host-cli.js")).runRemoteHostCommand(argv.slice(1), write, dirname(database));
  }
  const central = grokReq.requested ? null : await maybeRunRemoteCommand(argv, mainOptions.remote ?? mainOptions.connect);
  if (typeof central === "number") return central;
  if (central !== null) argv = central.local;
  const connected = grokReq.requested ? null : await maybeRunConnectCommand(argv, write, mainOptions.connect);
  if (connected !== null) return connected;
  if (argv[0] === "handoff") {
    if (argv.slice(1).includes("--help") || argv.slice(1).includes("-h")) {
      write(HANDOFF_HELP);
      return 0;
    }
    const { maybeRunHandoffCommand } = await import("./handoff-cli.js");
    const handoffCode = await maybeRunHandoffCommand(argv, write, connectOptions ?? {});
    if (handoffCode !== null) return handoffCode;
  }
  if (argv[0] === "--remote") {
    return runRemoteTuiCommand(argv.slice(1), write, connectOptions ?? {});
  }
  if ((argv[0] === "chat" || argv[0] === "brief") && argv.includes("--local")) argv = argv.filter(arg => arg !== "--local");
  const [first, ...rest] = argv;
  if (first === "help") {
    // The bare word, because somebody will type it — never scanned as a
    // path named "help".
    write(HELP);
    return 0;
  }
  if (first === "link" || first === "unlink") {
    return runLinkCommand(first, rest, write, mainOptions.binSource);
  }
  if (first === "update") return (await import("./toolroll-update-cli.js")).runUpdateCommand(rest, write, mainOptions.update);
  // `toolroll release approve`: a person's approval, with the operate commands' own credential prompt and context.
  if (first === "release" && rest[0] === "approve") return runOperate("release", rest, write, mainOptions.operate ?? {});
  if (first === "release") {
    const { runReleaseCommand } = await import("./release-cli.js");
    return runReleaseCommand(rest, write, { releaseLease: lease => runOperate("worker", ["release", ...lease], write, mainOptions.operate ?? {}), ...mainOptions.release });
  }
  if (first === "contract") return runContractCommand(rest, write);
  if (first === "demo") return runDemoCommand(rest, write, mainOptions.demo);
  if (first === "skills") return runSkillsCommand(rest, write);
  if (first === "repos") {
    if (rest.includes("--help") || rest.includes("-h")) { write(REPOS_HELP); return 0; }
    return runReposCommand(rest, write, mainOptions.onboard);
  }
  if (first === "pulls") return runPullsCommand(rest, write);
  // The workbench's look: read it, switch its theme, or put it back (undo for the lead's toolroll_view_set).
  if (first === "view") {
    if (rest.includes("--help") || rest.includes("-h")) { write(VIEW_HELP); return 0; }
    return (await import("./view-tools.js")).runViewCommand(rest, write, mainOptions.viewRunner);
  }
  if (first === "flows" && (rest.includes("--help") || rest.includes("-h")) && !rest.includes("--json")) {
    write(FLOWS_HELP);
    return 0;
  }
  if (first === "lead" && (rest.includes("--help") || rest.includes("-h")) && !rest.includes("--json")) {
    write(LEAD_HELP);
    return 0;
  }
  if (first === "grok" && (rest.includes("--help") || rest.includes("-h")) && !rest.includes("--json")) {
    write(GROK_HELP);
    return 0;
  }
  if (first === "card" && (rest.includes("--help") || rest.includes("-h")) && !rest.includes("--json")) {
    write(CARD_HELP);
    return 0;
  }
  if ((first === "config" || first === "models") && (rest.includes("--help") || rest.includes("-h")) && !rest.includes("--json")) {
    if (first === "config") {
      const { PROVIDER_ID_VALUES } = await import("./contracts/provider.js");
      write(configHelp(PROVIDER_ID_VALUES));
    } else {
      write(MODELS_HELP);
    }
    return 0;
  }
  if (first === "card" && !rest.includes("--help") && !rest.includes("-h")) {
    const [{ CARD_SOURCES }, { CARD_PANEL_VALUE_FLAGS, isPanelCardCliInvocation, runPanelCardCommand }, { parseOperateArgs }] = await Promise.all([
      import("./card-catalog.js"),
      import("./panels.js"),
      import("./operate.js"),
    ]);
    const parsed = parseOperateArgs(rest, CARD_PANEL_VALUE_FLAGS);
    if (!("error" in parsed) && isPanelCardCliInvocation(parsed.positional, parsed.flags, CARD_SOURCES)) {
      const json = parsed.flags.has("json");
      const registered = await loadRepos(configPath(process.env, homedir())).catch(() => ({ error: "unreadable" as const }));
      const repos = "error" in registered ? [] : registered.repos;
      return runPanelCardCommand(parsed.positional, parsed.flags, {
        json,
        now: mainOptions.operate?.now ?? new Date(),
        repos,
        ok: (result, lines) => {
          write(json ? envelopeJson({ ok: true, command: "card", ...result }) : lines().join("\n"));
          return 0;
        },
        no: (reason, message) => {
          write(json ? envelopeJson({ ok: false, command: "card", reason, message }) : message);
          return reason === "usage" ? 2 : 3;
        },
      });
    }
  }
  if (first === "graph") return runGraphCommand(rest, write);
  if (first !== undefined && OPERATE_COMMANDS.has(first)) {
    return runOperate(first, rest, write, mainOptions.operate ?? {});
  }
  // Easy start (A): bare `toolroll` (or with --web / --project-root) at a person's terminal — no --json, not under a
  // coding agent — starts this computer's Toolroll and opens the terminal UI. Anything else keeps its behaviour below.
  const startArgs = easyStartArgs(argv);
  if (startArgs !== null) {
    const terminal = mainOptions.easyStart?.terminal ?? (process.stdin.isTTY === true && process.stdout.isTTY === true);
    const agent = terminal && (mainOptions.easyStart?.underAgent ?? underAgent(process.env));
    if (easyStartApplies(argv, { stdin: terminal, stdout: terminal, agent })) {
      const databaseFile = mainOptions.operate?.databaseFile ?? databasePath(process.env, homedir());
      const easy = await import("./easy-start.js");
      const seams = easy.defaultEasyStartSeams({
        databaseFile, write, build: (await import("./monitoring.js")).packageVersion(),
        ...(mainOptions.operate === undefined ? {} : { operate: mainOptions.operate }),
        admit: repo => runReposCommand(["add", repo], write, mainOptions.onboard),
        ...(startArgs.screenReader === true ? { screenReader: true } : {}),
        ...(startArgs.tuiBinary === undefined ? {} : { tuiBinary: startArgs.tuiBinary }),
      });
      return easy.runEasyStart("start", startArgs, { ...seams, ...mainOptions.easyStart?.seams });
    }
    if (startArgs.tuiBinary !== undefined) {
      write(agent
        ? "Toolroll detected a coding-agent session. Open the workbench launcher yourself from a fresh terminal session."
        : "The workbench needs interactive input and output. Run the launcher in a terminal window.");
      return USAGE_EXIT;
    }
  }
  // Cockpit B1: the scan by name, and bare `toolroll` in a repository starting (or attaching to) its console.
  // `toolroll scan --help` prints the scan's own options; top-level help stays about the work.
  const scanNamed = first === "scan";
  if (scanNamed) argv = rest;
  else if (isBareInvocation(argv)) {
    const databaseFile = mainOptions.operate?.databaseFile ?? databasePath(process.env, homedir());
    const started = await runQuickStart(argv, write, {
      databaseFile, cwd: process.cwd(), env: process.env, terminal: process.stdout.isTTY === true,
      build: (await import("./monitoring.js")).packageVersion(),
      findRepo: async cwd => { const top = await execRun("git", ["rev-parse", "--show-toplevel"], { cwd, timeoutMs: 10_000 }); return top.code === 0 ? top.stdout.trim() : null; },
      enrolled: async repo => { const loaded = await loadRepos(registryBeside(databaseFile)); return !("error" in loaded) && loaded.repos.includes(repo); },
      admit: repo => runReposCommand(["add", repo], write, mainOptions.onboard),
      startUp: () => runOperate("up", [], write, mainOptions.operate ?? {}),
      setUp: async () => { const mode = (await import("./easy-start.js")).localModeRead(databaseFile); return mode === "on" || mode === "off"; },
      openBrowser: async url => { (await import("./operate.js")).openBrowser(url); },
      ...mainOptions.quickStart,
    });
    if (started !== null) return started;
  }

  const parsed = parseArgs(argv);

  if ("error" in parsed) {
    write(parsed.error);
    return USAGE_EXIT;
  }

  const { options } = parsed;
  if (options.help) {
    write(scanNamed ? SCAN_HELP : HELP);
    return 0;
  }

  const now = new Date();

  // An enrolled list is a decision the operator already made; honour it unless
  // they asked otherwise by naming paths or passing --all.
  const enrolled = await loadRepos(configFile());
  if ("error" in enrolled) {
    write(enrolled.error);
    return 1;
  }
  if (!options.all && !options.rootsGiven && enrolled.repos.length > 0) {
    return reportEnrolled(enrolled.repos, options, now, write);
  }

  const { present, missing } = partitionRoots(options.roots, existsSync);

  // A path that does not exist is a typo, not an empty search, and saying
  // "no repositories found" about it would be answering a question we never
  // asked. Warnings go inside the envelope in JSON mode so it stays
  // parseable — and when NOTHING was scannable the envelope says ok:false
  // (aligned with `pulls`), because an all-missing scan that reported
  // ok:true let a typo'd command read as success.
  if (present.length === 0) {
    write(
      options.json
        ? renderMissingJson(options.roots, missing, now)
        : describeMissing(missing, options.rawRoots, options.roots),
    );
    return USAGE_EXIT;
  }
  if (missing.length > 0 && !options.json) {
    write(describeMissing(missing, options.rawRoots, options.roots));
    write("");
  }

  const repos = await discover(present, {
    scan: { maxDepth: options.maxDepth, includeHidden: options.includeHidden },
    dirty: options.dirty,
  });
  const remote = await maybeReadRemote(repos, options);

  const output = options.json
    ? renderJson(repos, present, missing, now, remote)
    : renderReport(repos, { now, roots: present, ...(remote === undefined ? {} : { remote }) });

  write(output);
  return 0;
}

/**
 * Pull requests and issues, unless the operator asked to stay local.
 *
 * Reading them is the difference between "every branch in flight" and "every
 * branch, pull request and issue in flight", which is what the milestone asks
 * for — but it is also the only part of this report that touches the network,
 * so it is bounded and `--local` turns it off entirely.
 */
async function maybeReadRemote(
  repos: readonly RepoSnapshot[],
  options: CliOptions,
): Promise<RemoteMap | undefined> {
  if (options.local) return undefined;
  const { readRemote } = await import("./remote.js");
  return readRemote(repos.map(repo => ({ path: repo.path, remoteUrl: repo.remoteUrl })));
}

function configFile(): string {
  return configPath(process.env, homedir());
}

/**
 * Report the enrolled repositories directly. A path that has since been moved
 * or deleted is named rather than silently dropped — a list that quietly
 * shrinks is worse than one that tells you it is stale.
 */
async function reportEnrolled(
  repos: readonly string[],
  options: CliOptions,
  now: Date,
  write: Write,
): Promise<number> {
  const { present, missing } = partitionRoots(repos, existsSync);
  const snapshots = await inspectAll(present, { dirty: options.dirty });
  const remote = await maybeReadRemote(snapshots, options);

  if (options.json) {
    write(renderJson(snapshots, present, missing, now, remote));
    return 0;
  }

  if (missing.length > 0) {
    for (const repo of missing) write(`${repo} is enrolled but is no longer there.`);
    write(`Drop it with \`toolroll repos remove ${missing[0]}\`.`);
    write("");
  }
  write(
    renderReport(snapshots, {
      now,
      roots: present,
      ...(remote === undefined ? {} : { remote }),
    }),
  );
  return 0;
}

export function partitionRoots(
  roots: readonly string[],
  exists: (path: string) => boolean,
): { present: string[]; missing: string[] } {
  return {
    present: roots.filter(exists),
    missing: roots.filter(root => !exists(root)),
  };
}

/**
 * A missing root that was typed as a bare word — no separator, no leading
 * dot, no home shorthand — is as likely a mistyped COMMAND as a missing
 * folder, and after `resolve()` the two are indistinguishable. The message
 * names both readings instead of guessing (Codex round-4 finding 18);
 * path-shaped roots keep the plain missing-path sentence.
 */
function describeMissing(missing: readonly string[], rawRoots: readonly string[] = [], roots: readonly string[] = []): string {
  const rawOf = new Map<string, string>();
  roots.forEach((resolved, index) => {
    const raw = rawRoots[index];
    if (raw !== undefined) rawOf.set(resolved, raw);
  });
  const bareWord = (raw: string | undefined): boolean =>
    raw !== undefined && !/[/\\~]/.test(raw) && !raw.startsWith(".");
  return missing
    .map(root =>
      bareWord(rawOf.get(root))
        ? `${root} does not exist — if you meant a command, \`toolroll --help\` and \`toolroll internals\` list them; to scan a folder, give a path that exists.`
        : `${root} does not exist — check the path.`,
    )
    .join("\n");
}

/** The all-missing scan envelope: honest ok:false with the scan fields kept. */
function renderMissingJson(roots: readonly string[], missingRoots: readonly string[], now: Date): string {
  return envelopeJson({
    ok: false,
    command: "scan",
    reason: "no-repositories",
    message: "none of the given paths exist — nothing was scanned",
    scannedAt: now.toISOString(),
    roots,
    missingRoots,
    remoteRead: false,
    repos: [],
  });
}

/**
 * `repos` with no arguments lists what is connected and shows how to change
 * it, so the way to adjust the list is visible at the moment you are looking
 * at it — rather than being something you have to remember a flag for.
 */
async function runReposCommand(argv: readonly string[], write: Write, onboard?: MainOptions["onboard"]): Promise<number> {
  // `repos` honors the machine contract like everything else (audit TG-3):
  // --json answers with one envelope, whatever the outcome.
  // The lead adds with its token (--token <t>, --token=<t> or TOOLROLL_LEAD_TOKEN); the owner needs none. A token is
  // random base64url and may start with "--": it is the next argument, whatever it looks like.
  const tokenAt = argv.findIndex(argument => argument === "--token" || argument.startsWith("--token="));
  const tokenInline = tokenAt !== -1 && argv[tokenAt] !== "--token";
  const tokenFlag = tokenAt === -1 ? undefined : tokenInline ? argv[tokenAt]!.slice("--token=".length) : argv[tokenAt + 1];
  const json = argv.includes("--json");
  const bare = argv.filter((argument, index) => argument !== "--json" && (tokenAt === -1 || (index !== tokenAt && (tokenInline || index !== tokenAt + 1))));
  const remoteAt = bare.indexOf("--remote");
  const remoteUrl = remoteAt === -1 ? undefined : bare[remoteAt + 1];
  const [action, ...paths] = bare.filter((_, i) => remoteAt === -1 || (i !== remoteAt && i !== remoteAt + 1));
  if (remoteAt !== -1 && (action !== "add" || bare.filter(v => v === "--remote").length !== 1 || remoteUrl === undefined || remoteUrl.startsWith("-") || paths.length > 1)) {
    const message = "Use repos add <project> --remote <url> for one project.";
    write(json ? envelopeJson({ ok: false, command: "repos", reason: "usage", message }) : message);
    return USAGE_EXIT;
  }
  const databaseFile = databasePath(process.env, homedir());
  const file = registryBeside(databaseFile);
  // A dash-led token is the token, unless it is exactly one of this command's flags (never swallowed).
  if (tokenAt !== -1 && (tokenFlag === undefined || tokenFlag === "" || (!tokenInline && ["--json", "--remote", "--token"].includes(tokenFlag)))) {
    const message = "--token needs the lead token";
    write(json ? envelopeJson({ ok: false, command: `repos ${action ?? ""}`.trim(), reason: "usage", message }) : message);
    return USAGE_EXIT;
  }
  const envLead = envValue(process.env, "LEAD_TOKEN");
  const leadToken = tokenFlag ?? (envLead === undefined || envLead === "" ? undefined : envLead);
  // Dispatched BEFORE the registry load (verification finding 3): a
  // malformed registry must not mask this command's own parsing, its
  // read-only preview, or its taxonomy — enrollment reads the registry
  // through the locked primitive at the moment it writes.
  if (action === "add-from-github") {
    return addFromGithubCommand(bare.slice(1), json, write, { databaseFile, registryFile: file, ...(leadToken === undefined ? {} : { leadToken }) }, onboard);
  }
  const loaded = await loadRepos(file);
  if ("error" in loaded) {
    write(json ? envelopeJson({ ok: false, command: "repos", reason: "unreadable", message: loaded.error }) : loaded.error);
    return 1;
  }

  if (action === undefined) {
    const store = openStore(databaseFile);
    try {
      const projects = loaded.repos.map(repo => ({ repo, remoteUrl: store.projectRemote(repo) }));
      if (json) {
        write(envelopeJson({ ok: true, command: "repos", count: loaded.repos.length, repos: loaded.repos, projects, file }));
        return 0;
      }
      return listRepos(loaded.repos, file, write, new Map(projects.map(p => [p.repo, p.remoteUrl])));
    } finally { store.close(); }
  }
  if (action !== "add" && action !== "remove") {
    const message = `unknown command \`repos ${action}\` — try \`repos\`, \`repos add\`, \`repos remove\`, or \`repos add-from-github <owner/name>\``;
    write(json ? envelopeJson({ ok: false, command: "repos", reason: "usage", message }) : message);
    return USAGE_EXIT;
  }

  // `repos add` with no path means the repository you are standing in.
  const targets = (paths.length > 0 ? paths : [process.cwd()]).map(path => resolve(path));
  const lines: string[] = [];
  const said: { reason?: string; projects?: unknown[] } = {};
  const say = json ? (line: string) => lines.push(line) : write;
  const code = await withAdmission({ databaseFile, registryFile: file, ...(leadToken === undefined ? {} : { leadToken }) }, say, said, admission =>
    action === "add" ? addToRepos(admission, targets, say, said, json, remoteUrl) : removeFromRepos(admission, targets, say, said));
  if (json) {
    write(
      envelopeJson({
        ok: code === 0,
        command: `repos ${action}`,
        ...(code === 0 ? {} : { reason: said.reason ?? "usage" }),
        message: lines.join(" "),
        targets,
        ...(said.projects === undefined ? {} : { projects: said.projects }),
      }),
    );
  }
  return code;
}

type Admission = { store: Store; registryFile: string; actor: AdmissionActor };

/** Open this installation's database as the owner (or its lead) for one addition or removal. */
async function withAdmission(
  where: { databaseFile: string; registryFile: string; leadToken?: string },
  write: Write,
  said: { reason?: string },
  body: (admission: Admission) => Promise<number>,
): Promise<number> {
  let store: Store;
  try {
    store = openStore(where.databaseFile);
  } catch (error) {
    said.reason = "database";
    write(`Toolroll's database couldn't be opened (${String((error as Error).message ?? error)}). Nothing changed.`);
    return 1;
  }
  try {
    const actor = commandLineActor(store, { databaseFile: where.databaseFile, ...(where.leadToken === undefined ? {} : { leadToken: where.leadToken }) });
    if ("ok" in actor) {
      said.reason = "refused";
      write(actor.message);
      return 3;
    }
    return await body({ store, registryFile: where.registryFile, actor });
  } finally {
    store.close();
  }
}

function listRepos(repos: readonly string[], file: string, write: Write, remotes: ReadonlyMap<string, string | null>): number {
  if (repos.length === 0) {
    write("No repositories connected. Toolroll reports on everything it can find.");
    write("");
    write("Connect the ones you actually work in:");
    write("  toolroll repos add ~/code/thing");
    write("  toolroll repos add            # the repo you are standing in");
    return 0;
  }

  write(`${repos.length === 1 ? "1 repository" : `${repos.length} repositories`} connected:`);
  for (const repo of repos) {
    write(`  ${repo}${existsSync(repo) ? "" : "   (missing)"}`);
    write(`    Recorded remote: ${remotes.get(repo) ?? "None"}`);
  }
  write("");
  write("  toolroll repos add <path>      add another; it is in the console at once");
  write("  toolroll repos remove <path>   take one out of the console; its tasks stay");
  write("  toolroll repos add-from-github <owner/name> --root <dir>   clone from GitHub and connect");
  write("  toolroll --all                 report everything, ignoring this list");
  write(`  ${file}`);
  return 0;
}

/** The exit code an admission failure answers with: a folder problem is the caller's to fix (usage). */
function admissionExit(reason: string): number {
  return reason === "not-git" || reason === "unavailable" ? USAGE_EXIT : 1;
}

async function addToRepos(admission: Admission, targets: readonly string[], write: Write, said: { reason?: string; projects?: unknown[] }, json: boolean, remoteUrl?: string): Promise<number> {
  // Every folder is proved before anything is written: one that is not a
  // repository fails here, not later and further away.
  let refused = false;
  for (const path of targets) {
    const proved = await proveProjectRoot(path);
    if (!proved.ok) {
      write(proved.message);
      said.reason ??= proved.reason;
      refused = true;
    }
  }
  if (refused) return USAGE_EXIT;
  const now = new Date();
  const running = consoleRunning(admission.store, now);
  const projects: { repo: string; name: string; added: boolean; remoteUrl: string | null; quickSuggestions?: QuickSuggestion[] }[] = [];
  for (const path of targets) {
    const admitted = await admitProject(admission.store, { registryFile: admission.registryFile, path, actor: admission.actor, now, captureOrigin: true, ...(remoteUrl === undefined ? {} : { remoteUrl }) });
    if (!admitted.ok) {
      // The updater's own taxonomy survives (verification finding 4): a held
      // lock or a malformed registry is an operational fact, never "usage".
      said.reason = admitted.reason;
      said.projects = projects;
      write(admitted.message);
      return admissionExit(admitted.reason);
    }
    const quickSuggestions = await addedQuickChecks(admission.store, admitted);
    projects.push({ repo: admitted.repo, name: admitted.name, added: admitted.added, remoteUrl: admitted.remote.url, ...(quickSuggestions.length ? { quickSuggestions } : {}) });
    write(addedWords(admitted.name, admitted.added, running));
    // A remote is named only when there is one: a repository with none needs nothing more to start (day-one words).
    if (admitted.remote.url !== null) write(`Remote: ${admitted.remote.url}`);
    if (!json) quickCheckLines(admitted.repo, quickSuggestions, write);
  }
  said.projects = projects;
  return 0;
}

async function removeFromRepos(admission: Admission, targets: readonly string[], write: Write, said: { reason?: string; projects?: unknown[] }): Promise<number> {
  const now = new Date();
  const projects: { repo: string; name: string; removed: boolean }[] = [];
  for (const path of targets) {
    const released = await releaseProject(admission.store, { registryFile: admission.registryFile, path, actor: admission.actor, now });
    if (!released.ok) {
      said.reason = released.reason;
      said.projects = projects;
      write(released.message);
      return admissionExit(released.reason);
    }
    projects.push({ repo: released.repo, name: released.name, removed: released.removed });
    write(released.removed
      ? `Removed ${released.name}; it is no longer in the console. Its tasks and results stay saved.`
      : `${released.name} isn't added, so nothing changed.`);
  }
  said.projects = projects;
  return 0;
}

/**
 * `repos add-from-github <owner/name>` — the console onboarding ceremony's
 * CLI twin (onboarding rounds 1-4; named in the ledger as the companion):
 * strict parse, gh preview BEFORE any write, the same large-repo gate, the
 * claim-first clone, and enrollment through the ONE locked registry
 * primitive. Preview by default; --yes clones. Windows refuses like the
 * console does — tree death cannot be proven there.
 */
async function addFromGithubCommand(
  argv: readonly string[], json: boolean, write: Write,
  where: { databaseFile: string; registryFile: string; leadToken?: string }, onboard?: MainOptions["onboard"],
): Promise<number> {
  const command = "repos add-from-github";
  const answer = (reason: string, message: string, code: number, extra: Record<string, unknown> = {}): number => {
    write(json ? envelopeJson({ ok: false, command, reason, message, ...extra }) : message);
    return code;
  };
  const usage = "`toolroll repos add-from-github <owner/name | github.com link> --root <dir> [--large-ok] [--yes] [--json]`";
  let spec: string | undefined;
  let rootGiven: string | undefined;
  let yes = false;
  let largeOk = false;
  for (let index = 0; index < argv.length; index++) {
    const argument = argv[index] as string;
    if (!argument.startsWith("-")) {
      if (spec !== undefined) return answer("usage", "one repository at a time", USAGE_EXIT);
      spec = argument;
      continue;
    }
    if (argument === "--yes") { yes = true; continue; }
    if (argument === "--large-ok") { largeOk = true; continue; }
    if (argument === "--root") {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith("-")) return answer("usage", "--root needs a directory", USAGE_EXIT);
      rootGiven = value;
      index += 1;
      continue;
    }
    if (argument === "-h" || argument === "--help") return answer("usage", usage, USAGE_EXIT);
    return answer("usage", `unknown option ${argument} for \`repos add-from-github\``, USAGE_EXIT);
  }
  if (spec === undefined) return answer("usage", usage, USAGE_EXIT);
  const shape = parseGithubRepo(spec);
  if (!shape.ok) return answer("usage", shape.problem, USAGE_EXIT);
  if (rootGiven === undefined) return answer("usage", "--root <dir> names where the clone lands (an existing directory)", USAGE_EXIT);
  let root: string;
  try {
    root = realpathSync(resolve(rootGiven));
  } catch {
    return answer("usage", `--root ${rootGiven} does not exist`, USAGE_EXIT);
  }
  if (!lstatSync(root).isDirectory()) return answer("usage", `--root ${rootGiven} is not a directory`, USAGE_EXIT);
  // The platform refusal comes AFTER the invocation is proved well-formed
  // (verification finding 3): a Windows user still learns their typo first.
  if (process.platform === "win32") {
    return answer("platform", "adding from GitHub is not supported on Windows yet — the clone's process tree cannot be proven dead there", 1);
  }

  const previewed = await (onboard?.preview ?? previewGithubRepo)(shape.owner, shape.name);
  if (!previewed.ok) return answer(previewed.reason, previewed.message, 1);
  const reparsed = parseGithubRepo(previewed.preview.nameWithOwner);
  if (!reparsed.ok) return answer("malformed", "GitHub named a repository shape this command refuses — nothing was written", 1);
  const target = join(root, reparsed.name);
  if (dirname(target) !== root) return answer("usage", "the target escaped its root — refused; nothing was written", USAGE_EXIT);
  const diskUsageKib =
    typeof previewed.preview.diskUsageKib === "number" && Number.isFinite(previewed.preview.diskUsageKib) && previewed.preview.diskUsageKib >= 0
      ? previewed.preview.diskUsageKib
      : null;
  const large = isLargeRepo({ ...previewed.preview, diskUsageKib });
  const size = diskUsageKib === null ? "size unknown" : `${Math.max(1, Math.round(diskUsageKib / 1024))} MiB`;

  if (!yes) {
    if (json) {
      write(envelopeJson({
        ok: false, command, reason: "unconfirmed",
        preview: { nameWithOwner: previewed.preview.nameWithOwner, visibility: previewed.preview.visibility, diskUsageKib, large, target },
      }));
      return 3;
    }
    write("Would clone, exactly:");
    write(`  ${previewed.preview.nameWithOwner}  (${previewed.preview.visibility} · ${size}${large ? " — LARGE or unknown; --large-ok will be required" : ""})`);
    write(`  into ${target}, then connect it`);
    write("");
    write("Nothing was written. Re-run with --yes to apply.");
    return 3;
  }
  if (large && !largeOk) {
    return answer("large", `${previewed.preview.nameWithOwner} is large or of unknown size (${size}) — add --large-ok to clone it anyway; nothing was written`, 3);
  }

  // Who may add is settled before anything is cloned.
  const said: { reason?: string } = {};
  const problems: string[] = [];
  const allowed = await withAdmission(where, line => problems.push(line), said, async () => 0);
  if (allowed !== 0) return answer(said.reason ?? "refused", problems.join(" "), allowed);
  const cloned = await (onboard?.clone ?? cloneGithubRepo)(previewed.preview.nameWithOwner, root, async (cwd: string) => {
    const proof = await execRun("git", ["rev-parse", "--show-toplevel"], { cwd, timeoutMs: 15_000 });
    return { code: proof.code, stdout: proof.stdout };
  });
  if (!cloned.ok) return answer(cloned.reason, cloned.message, 1);
  if (cloned.target !== target) {
    return answer("malformed", "the clone answered with a different path than the preview promised — refused; nothing was connected", 1);
  }
  // The clone joins through the same admission as `repos add` and the console.
  let words = "";
  let quickSuggestions: QuickSuggestion[] = [];
  const code = await withAdmission(where, line => problems.push(line), said, async admission => {
    const now = new Date();
    const admitted = await admitProject(admission.store, { registryFile: admission.registryFile, path: cloned.target, actor: admission.actor, now });
    if (!admitted.ok) {
      said.reason = admitted.reason;
      problems.push(`${cloned.target} is cloned but not added — ${admitted.message} Add it with \`repos add ${cloned.target}\`.`);
      return 1;
    }
    quickSuggestions = await addedQuickChecks(admission.store, admitted);
    words = addedWords(admitted.name, admitted.added, consoleRunning(admission.store, now));
    return 0;
  });
  if (code !== 0) return answer(said.reason ?? "failed", problems.join(" "), code);
  if (json) {
    write(envelopeJson({ ok: true, command, target: cloned.target, nameWithOwner: previewed.preview.nameWithOwner, ...(quickSuggestions.length ? { quickSuggestions } : {}) }));
    return 0;
  }
  write(`Cloned ${previewed.preview.nameWithOwner} into ${cloned.target}.`);
  write(words);
  quickCheckLines(cloned.target, quickSuggestions, write);
  write("Large-file objects were not downloaded — run `git lfs pull` in the repository when you need them.");
  return 0;
}

/**
 * `pulls` reads the same repositories the default report does, because the
 * question "what is waiting on me" is asked about the same set of work. It is
 * a separate command rather than part of the report because it costs a network
 * round trip per repository, and the default report is meant to stay local.
 */
async function runPullsCommand(argv: readonly string[], write: Write): Promise<number> {
  const json = argv.includes("--json");
  const unknown = argv.find(argument => argument.startsWith("-") && argument !== "--json");
  if (unknown !== undefined) {
    write(`unknown option ${unknown} — \`pulls\` takes paths and --json`);
    return USAGE_EXIT;
  }

  const named = argv.filter(argument => !argument.startsWith("-")).map(path => resolve(path));
  const targets = named.length > 0 ? named : await defaultPullTargets(write);
  if (targets === null) return 1;

  const { present, missing } = partitionRoots(targets, existsSync);
  if (present.length === 0) {
    write(json ? envelopeJson({ ok: false, command: "pulls", reason: "no-repositories", message: describeMissing(missing), groups: [] }) : describeMissing(missing));
    return USAGE_EXIT;
  }

  const groups: PullGroup[] = await Promise.all(
    present.map(async path => {
      const read = await readPulls(path);
      return { repo: basename(path), pulls: read.pulls, problems: read.problems };
    }),
  );

  write(
    json
      ? envelopeJson({ ok: true, command: "pulls", count: groups.length, groups })
      : renderPulls(groups, { now: new Date() }),
  );
  return 0;
}

/**
 * `graph` answers "what work graph is already here", which is the question
 * standing between discovery and anything autonomous. It reads the same
 * repositories the report does, and like everything else in M0 it writes
 * nothing: detection is not authorization.
 */
async function runGraphCommand(argv: readonly string[], write: Write): Promise<number> {
  const json = argv.includes("--json");
  const unknown = argv.find(argument => argument.startsWith("-") && argument !== "--json");
  if (unknown !== undefined) {
    write(`unknown option ${unknown} — \`graph\` takes paths and --json`);
    return USAGE_EXIT;
  }

  const named = argv.filter(argument => !argument.startsWith("-")).map(path => resolve(path));
  const targets = named.length > 0 ? named : await defaultPullTargets(write);
  if (targets === null) return 1;

  const { present, missing } = partitionRoots(targets, existsSync);
  if (present.length === 0) {
    write(json ? envelopeJson({ ok: false, command: "graph", reason: "no-repositories", message: describeMissing(missing), detections: [] }) : describeMissing(missing));
    return USAGE_EXIT;
  }

  const detections = await detectGraphs(present);

  // An enrolled backend outranks anything detection would have picked — the
  // ladder's first rung, and now reachable because grants are persisted. An
  // operator who already said which one must not be re-asked because a second
  // tracker turned up somewhere else on the machine.
  const enrolled = enrolledBackend(present);

  // The envelope carries the choice and the setup commands, not just the raw
  // detections: an agent reading this has the same question a person does —
  // what is here, what would you use, and what would I have to run.
  const envelope = {
    detections,
    choice: chooseBackend(detections, enrolled === undefined ? {} : { enrolled }),
    setup: setupOptions(),
  };

  write(
    json
      ? envelopeJson({ ok: true, command: "graph", ...envelope })
      : renderGraph(detections, enrolled === undefined ? {} : { enrolled }),
  );
  return 0;
}

/**
 * The backend enrolled for any of these repositories, if one is.
 *
 * Read-only and failure-tolerant on purpose: `graph` is a reporting command,
 * and a queue that cannot be opened must degrade to plain detection rather
 * than take the report down with it.
 */
function enrolledBackend(repos: readonly string[]): BackendKind | undefined {
  const store = openStoreReadOnly(databasePath(process.env, homedir()));
  if (store === null) return undefined;
  try {
    const wanted = new Set(repos);
    const grant = store.listGrants().find((one: BackendGrant) => wanted.has(one.repo));
    // A grant may name the built-in store, which detection never reports, so
    // only a backend the graph report knows about is passed through.
    return grant !== undefined && isBackendKind(grant.backend) ? grant.backend : undefined;
  } catch {
    // An older or incomplete layout degrades to detection, never a migration.
    return undefined;
  } finally {
    store.close();
  }
}

function isBackendKind(name: string): name is BackendKind {
  return Object.prototype.hasOwnProperty.call(GRAPH_LABELS, name);
}

/** null means the configuration could not be read, and was already reported. */
async function defaultPullTargets(write: Write): Promise<string[] | null> {
  const enrolled = await loadRepos(configFile());
  if ("error" in enrolled) {
    write(enrolled.error);
    return null;
  }
  return enrolled.repos.length > 0 ? enrolled.repos : [process.cwd()];
}

export type LinkArgs = { to?: string; yes: boolean };

export function parseLinkArgs(argv: readonly string[]): { args: LinkArgs } | { error: string } {
  const args: LinkArgs = { yes: false };

  for (let index = 0; index < argv.length; index++) {
    const argument = argv[index] as string;
    if (argument === "--yes" || argument === "-y") {
      args.yes = true;
    } else if (argument === "--to") {
      const dir = argv[++index];
      if (dir === undefined) return { error: "--to needs a directory" };
      args.to = dir;
    } else {
      return { error: `unknown option ${argument} — try \`toolroll --help\`` };
    }
  }

  return { args };
}

/**
 * Both halves show their work before doing it. Nothing changes without --yes,
 * which is the same courtesy this tool extends to `bd init`.
 */
async function runLinkCommand(
  command: "link" | "unlink",
  argv: readonly string[],
  write: Write,
  binSource: string | undefined,
): Promise<number> {
  const parsed = parseLinkArgs(argv);
  if ("error" in parsed) {
    write(parsed.error);
    return USAGE_EXIT;
  }

  const { to, yes } = parsed.args;

  const choice = chooseTarget({
    pathEntries: personPath().split(delimiter).filter(Boolean),
    home: homedir(),
    ...(to === undefined ? {} : { override: to }),
  });

  // Only `link` needs something to point at. Demanding a build before you are
  // allowed to uninstall would strand anyone whose dist/ has been cleaned.
  if (command === "unlink") return runUnlink(choice.dir, yes, write);

  const resolved = binSource === undefined ? resolveBinSource() : { source: binSource };
  if ("error" in resolved) {
    write(resolved.error);
    return USAGE_EXIT;
  }

  return runLink(resolved.source, choice, yes, write);
}

/**
 * A link must point at the built command. Running through tsx puts us in
 * src/, so resolve across to dist/ rather than linking a file node cannot run.
 */
function resolveBinSource(): { source: string } | { error: string } {
  const here = fileURLToPath(import.meta.url);
  const source = here.endsWith(".ts") ? resolve(dirname(here), "..", "dist", "cli.js") : here;

  if (!existsSync(source)) {
    return { error: "Run `npm run build` first — there is no built command to link to yet." };
  }
  return { source };
}

async function runLink(
  source: string,
  choice: { dir: string; onPath: boolean },
  yes: boolean,
  write: Write,
): Promise<number> {
  const plan = await planLink(source, choice.dir);

  if (plan.action === "conflict") {
    write(`${plan.target}: ${plan.reason}.`);
    write("Remove it yourself if you want it gone, or use --to <dir> to link elsewhere.");
    return 1;
  }
  if (plan.action === "already") {
    write(`Already linked: ${plan.target} → ${plan.source}`);
    return 0;
  }

  write(plan.action === "replace" ? `Will replace ${plan.target}` : `Will create ${plan.target}`);
  write(`             → ${plan.source}`);
  if (plan.action === "replace") write(`   (it currently points at ${plan.current})`);

  if (!yes) {
    write("");
    write("Nothing has been written. Re-run with --yes to do it.");
    return 0;
  }

  try {
    await applyLink(plan);
  } catch (error) {
    write(error instanceof Error ? error.message : String(error));
    return 1;
  }

  write("");
  write(`Linked. \`${BIN_NAME}\` is now a command.`);
  if (!choice.onPath) {
    write("");
    write(`${choice.dir} is not on your PATH. ${describePathFix(choice.dir)}`);
  }
  return 0;
}

/**
 * The instruction has to be one the operator can paste into the shell they are
 * actually in. `export` is meaningless in PowerShell, and the separator between
 * PATH entries is not `:` everywhere.
 */
function describePathFix(dir: string): string {
  if (process.platform === "win32") {
    return [
      "Add it for this session:",
      `  $env:PATH = "${dir}${delimiter}$env:PATH"`,
      "or permanently, for your user only:",
      `  setx PATH "${dir}${delimiter}%PATH%"`,
    ].join("\n");
  }
  return ["Add this to your shell profile:", `  export PATH="${dir}${delimiter}$PATH"`].join("\n");
}

async function runUnlink(dir: string, yes: boolean, write: Write): Promise<number> {
  const plan = await planUnlink(dir);

  if (plan.action === "absent") {
    write(`Nothing to remove: ${plan.target} does not exist.`);
    return 0;
  }
  if (plan.action === "foreign") {
    write(`${plan.target}: ${plan.reason}. Leaving it alone.`);
    return 1;
  }

  write(`Will remove ${plan.target} → ${plan.current}`);
  if (!yes) {
    write("");
    write("Nothing has been removed. Re-run with --yes to do it.");
    return 0;
  }

  await applyUnlink(plan);
  write("");
  write("Removed.");
  return 0;
}

/**
 * `skills install`: with --claude-code, install this binary's lead guides
 * in the user's Claude Code skills directory. Without it, retain the older
 * repository-local Agent Skills entry and optional managed AGENTS.md block.
 * Both paths preview by default, write only with --yes, and refuse files
 * they do not own.
 */
/** The skills subcommands and their EXACT flag vocabularies — consulted
 * by the parser above and compared verbatim by the command guide's tests
 * (arc-5 review, finding 5). */
export const SKILLS_ACTIONS = ["install", "list", "get"] as const;
export const SKILLS_FLAGS = {
  install: { json: "flag", yes: "flag", "claude-code": "flag", dir: "value", "write-context": "flag", repo: "value" },
  list: { json: "flag" },
  get: { json: "flag" },
} as const;

function runSkillsCommand(argv: readonly string[], write: Write): number {
  const json = argv.includes("--json");
  const action = argv.find(argument => !argument.startsWith("-"));
  const usage = (message: string): number => {
    write(json ? envelopeJson({ ok: false, command: action === undefined ? "skills" : `skills ${action}`, reason: "usage", message }) : message);
    return USAGE_EXIT;
  };
  if (action === undefined || !(SKILLS_ACTIONS as readonly string[]).includes(action)) {
    return usage("`toolroll skills install --claude-code [--dir <path>] [--yes]` · `skills install [--repo <path>] [--write-context] [--yes]` · `skills list` · `skills get <name>` — all take --json");
  }

  // Exact per-action vocabularies (arc-5 review, finding 5): an unknown
  // flag, a flagless --repo, or a stray positional is a usage refusal
  // here, never a silent ignore.
  const allowed = SKILLS_FLAGS[action as keyof typeof SKILLS_FLAGS];
  const positionals: string[] = [];
  for (let index = 0; index < argv.length; index++) {
    const argument = argv[index] as string;
    if (!argument.startsWith("-")) {
      positionals.push(argument);
      continue;
    }
    const name = argument.replace(/^--?/, "");
    if (name === "h" || name === "help") return usage(`\`toolroll skills ${action}\` — flags: ${Object.keys(allowed).map(one => `--${one}`).join(" ")}`);
    const arity = allowed[name as keyof typeof allowed] as "value" | "flag" | undefined;
    if (arity === undefined) return usage(`unknown option --${name} for \`skills ${action}\``);
    if (arity === "value") {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith("-")) return usage(`--${name} needs a value`);
      index += 1;
    }
  }

  if (action === "list") {
    if (positionals.length > 1) return usage("`skills list` takes no arguments");
    if (json) {
      write(envelopeJson({ ok: true, command: "skills list", guides: GUIDES.map(one => ({ name: one.name, title: one.title, oneLiner: one.oneLiner })) }));
      return 0;
    }
    write("Guides this exact binary serves — `toolroll skills get <name>`:");
    for (const guide of GUIDES) write(`  ${guide.name.padEnd(14)} ${guide.oneLiner}`);
    return 0;
  }

  if (action === "get") {
    const name = positionals[1];
    if (name === undefined || positionals.length > 2) return usage("`toolroll skills get <name>` — one guide name from `skills list`");
    const guide = guideNamed(name);
    if (guide === null) {
      // The command was valid and the named guide is absent: exit 3, the
      // answer is no — same shape as an unknown task or template.
      write(json
        ? envelopeJson({ ok: false, command: "skills get", reason: "unknown-skill", message: `no guide named ${name} — the guides are: ${GUIDES.map(one => one.name).join(", ")}` })
        : `no guide named ${name} — the guides are: ${GUIDES.map(one => one.name).join(", ")}`);
      return 3;
    }
    if (json) {
      write(envelopeJson({ ok: true, command: "skills get", name: guide.name, title: guide.title, content: guide.content }));
      return 0;
    }
    // Raw markdown alone — an agent pipes or reads it; no banner.
    write(guide.content);
    return 0;
  }

  // install
  const claudeCode = argv.includes("--claude-code");
  const confirmed = argv.includes("--yes");
  if (positionals.length > 1) return usage("`skills install` takes no arguments beyond its flags");

  if (claudeCode) {
    if (argv.includes("--repo") || argv.includes("--write-context")) {
      return usage("--claude-code uses --dir, not --repo or --write-context");
    }
    const dirAt = argv.indexOf("--dir");
    const directory = dirAt === -1
      ? defaultClaudeCodeSkillDir()
      : resolve(argv[dirAt + 1] as string);
    const plan = planClaudeCodeInstall(directory);
    if (!confirmed) {
      const blocked = plan.files.some(file => file.action === "refuse-foreign");
      const message = blocked
        ? "Nothing was written. Move the existing file you want to keep, or choose another --dir."
        : "Nothing was written. Re-run with --yes to install the Claude Code skill.";
      if (json) {
        write(envelopeJson({
          ok: false,
          command: "skills install",
          reason: "unconfirmed",
          message,
          plan,
        }));
        return 3;
      }
      write(`Would install the Claude Code skill in ${plan.directory}:`);
      for (const file of plan.files) {
        const action = file.action === "refuse-foreign"
          ? "REFUSED — this file was not written by the installer"
          : file.action;
        write(`  ${file.path}  (${action})`);
      }
      for (const path of plan.legacyFiles) write(`  ${path}  (remove — replaced by the new copy)`);
      write("");
      write(message);
      return 3;
    }

    const result = applyClaudeCodeInstall(directory);
    if (!result.ok) {
      write(json
        ? envelopeJson({ ok: false, command: "skills install", reason: result.reason, message: result.message, plan: result.plan })
        : result.message);
      return 1;
    }
    if (json) {
      write(envelopeJson({ ok: true, command: "skills install", target: "claude-code", wrote: result.wrote, plan: result.plan }));
      return 0;
    }
    for (const file of result.wrote) write(`wrote ${file}`);
    for (const path of result.plan.legacyFiles) write(`removed ${path}`);
    write("Claude Code will use the refreshed Toolroll guides in its next session.");
    return 0;
  }

  if (argv.includes("--dir")) return usage("--dir belongs with --claude-code");
  const repoAt = argv.indexOf("--repo");
  const repo = repoAt !== -1 ? resolve(argv[repoAt + 1] as string) : process.cwd();
  const writeContext = argv.includes("--write-context");

  if (!existsSync(join(repo, ".git"))) {
    write(json ? envelopeJson({ ok: false, command: "skills install", reason: "not-a-repo", message: `${repo} has no .git — name the repository with --repo` }) : `${repo} has no .git — name the repository with --repo`);
    return USAGE_EXIT;
  }

  const plan = planInstall(repo, writeContext);
  if (!confirmed) {
    if (json) {
      write(envelopeJson({ ok: false, command: "skills install", reason: "unconfirmed", plan }));
      return 3;
    }
    write(`Would write, exactly:`);
    write(`  ${plan.skillPath}  (${plan.skillAction === "refuse-foreign" ? "REFUSED — a skill this installer did not write is already there" : plan.skillAction})`);
    if (plan.legacySkillPath !== null) write(`  ${plan.legacySkillPath}  (remove — replaced by the new copy)`);
    if (plan.contextPath !== null) {
      write(`  ${plan.contextPath}  (${plan.contextAction} — only the marked block is ever touched)`);
    } else {
      write(`  AGENTS.md untouched — add --write-context to install the managed block, or paste it yourself:`);
      write("");
      for (const line of contextBlock().split("\n")) write(`  ${line}`);
    }
    write("");
    write("Nothing was written. Re-run with --yes to apply.");
    return 3;
  }

  const result = applyInstall(repo, writeContext);
  if (!result.ok) {
    write(json ? envelopeJson({ ok: false, command: "skills install", reason: result.reason, message: result.message }) : result.message);
    return 1;
  }
  if (json) {
    write(envelopeJson({ ok: true, command: "skills install", wrote: result.wrote, plan: result.plan }));
    return 0;
  }
  for (const file of result.wrote) write(`wrote ${file}`);
  if (result.plan.legacySkillPath !== null) write(`removed ${result.plan.legacySkillPath}`);
  write("Agents that read Agent Skills (claude, codex, gemini, opencode) will discover the queue on their next session here.");
  return 0;
}

/**
 * `toolroll demo` (adoption track, step 4): a seeded throwaway
 * sandbox served on localhost — ninety seconds from npx to seeing the
 * product mid-flight. Everything under one temp directory; the database
 * is stamped `demo` before any row exists, so every spending or
 * external-effect command fails closed on it forever, kept or not. The
 * throwaway password prints to the terminal and to a 0600 file in the
 * sandbox — never into the --json envelope.
 */
async function runDemoCommand(argv: readonly string[], write: Write, seams: MainOptions["demo"] = {}): Promise<number> {
  const json = argv.includes("--json");
  const keep = argv.includes("--keep");
  const portIndex = argv.indexOf("--port");
  const portGiven = portIndex === -1 ? "0" : (argv[portIndex + 1] ?? "");
  const port = Number(portGiven);
  const DEMO_USAGE = "`toolroll demo [--port <n>] [--host <addr>] [--allow-host name:port,…] [--keep]` — the port is a number under 65536; absent, a free one is picked";
  // Asking how it works never starts a sandbox.
  if (argv.includes("--help") || argv.includes("-h")) {
    write(json ? envelopeJson({ ok: true, command: "demo", usage: DEMO_USAGE }) : `${DEMO_USAGE}\n\nA throwaway sandbox: a scripted lead in Chat, sample projects and flows mid-flight. It never calls a model, spends or reaches outside; Ctrl-C removes it unless --keep.`);
    return 0;
  }
  if (!Number.isInteger(port) || port < 0 || port > 65_535) {
    write(json ? envelopeJson({ ok: false, command: "demo", reason: "usage", message: DEMO_USAGE }) : DEMO_USAGE);
    return 2;
  }
  // Reachability, same flags as `serve`: --host binds beyond localhost
  // (a tailnet, a LAN), and --allow-host names the Host headers the
  // console will answer to there — a bind on 0.0.0.0 alone still refuses
  // any name it was not told. Nothing here loosens the demo fence: the
  // database stays stamped, spend stays refused.
  const hostIndex = argv.indexOf("--host");
  const host = hostIndex === -1 ? "127.0.0.1" : (argv[hostIndex + 1] ?? "");
  const allowIndex = argv.indexOf("--allow-host");
  const allowedHosts =
    allowIndex === -1 ? [] : (argv[allowIndex + 1] ?? "").split(",").map(one => one.trim()).filter(one => one !== "");
  if (host === "" || host.startsWith("--") || (allowIndex !== -1 && allowedHosts.length === 0)) {
    write(json ? envelopeJson({ ok: false, command: "demo", reason: "usage", message: DEMO_USAGE }) : DEMO_USAGE);
    return 2;
  }

  const { createDemoSandbox } = await import("./demo.js");
  const { createDecisionServer } = await import("./serve.js");
  const now = new Date();
  const { sandbox, store, seed, evidenceRoot, passwordFile, lead } = createDemoSandbox(now);
  const server = createDecisionServer({
    store, evidenceRoot, clock: () => new Date(), repos: seed.repos, demoLead: lead, backgroundChecks: true,
    ...(allowedHosts.length === 0 ? {} : { allowedHosts }),
  });
  await new Promise<void>((ready, failed) => {
    server.once("error", failed);
    server.listen(port, host, ready);
  });
  const address = server.address();
  const boundPort = typeof address === "object" && address !== null ? address.port : port;
  // The greeting names a road that will actually answer: the first allowed
  // name when one was given, else the loopback.
  const url = allowedHosts.length > 0 ? `http://${allowedHosts[0]}` : `http://127.0.0.1:${boundPort}`;
  // Eight W2: a person at this terminal gets the browser opened signed in as the demo account, through a one-time link
  // on the loopback address the server actually bound (demo-sign-in.ts) — never under an agent, without a terminal, with
  // --json or on a wildcard/LAN bind, and never printed.
  const terminal = seams.terminal ?? (process.stdin.isTTY === true && process.stdout.isTTY === true);
  const demoSignIn = await import("./demo-sign-in.js");
  // Where this computer has no opener a page can be handed to (sign-in-page.ts), nothing is minted at all.
  const signInPage = await import("./sign-in-page.js");
  const canOpen = signInPage.platformOpener() !== null;
  // The page goes no later than the link's own deadline, counted from before it is minted.
  const { SIGN_IN_LINK_MS } = await import("./server/session.js");
  const linkExpiresAt = Date.now() + SIGN_IN_LINK_MS;
  const signIn = canOpen ? demoSignIn.demoSignInLink(server, seed.login.name, { stdin: terminal, stdout: terminal, agent: seams.underAgent ?? underAgent(process.env), json }) : null;

  // Never in an opener's arguments: a 0600 page in the sandbox moves the browser on to the link, and only the platform's
  // own opener gets that page's path (sign-in-page.ts). The page goes once the link is spent, or expires, or on stop.
  // Opened before the greeting, so it says "opened" only when the opener actually started and succeeded.
  let removePage = (): void => {};
  let opened = false;
  if (signIn !== null) {
    const page = await signInPage.openSignInLink(signIn, { parent: sandbox, spent: signInPage.ledgerSpent(store, "one-time link", seed.login.name), expiresAt: linkExpiresAt,
      ...(seams.opener === undefined ? {} : { opener: seams.opener }) });
    removePage = page.stop;
    opened = page.opened;
  }

  if (json) {
    // The password is deliberately NOT here (adoption review, finding 9):
    // envelopes land in logs. It lives in the 0600 file and on the TTY.
    write(envelopeJson({ ok: true, command: "demo", url, sandbox, login: { name: seed.login.name, passwordFile }, keep }));
  } else {
    write("Demo sandbox is up. Chat answers from a script: no model, no key, no cost, nothing leaves this machine.");
    write("");
    write(`  open      ${url}`);
    write(`  login     ${seed.login.name} / ${seed.login.password}`);
    write(`  sandbox   ${sandbox}`);
    write("");
    if (opened) {
      write("Opened in your browser, signed in.");
      write("");
    } else if (signIn !== null) {
      write("Your browser didn't open: go to the address above and sign in with the login above.");
      write("");
    }
    write("Open Chat and ask for a change, like \"fix the flaky refund test\".");
    write("For your own project, run `toolroll` in its folder.");
    write("");
    write(
      keep
        ? "Ctrl-C stops the server; the sandbox is KEPT. It stays a demo forever — every spending command refuses it."
        : "Ctrl-C stops the server and deletes the sandbox. --keep preserves it (still fenced from spending).",
    );
  }

  await new Promise<void>(done => {
    const stop = (): void => {
      process.off("SIGINT", stop);
      process.off("SIGTERM", stop);
      done();
    };
    process.on("SIGINT", stop);
    process.on("SIGTERM", stop);
    void seams.stop?.then(stop);
  });
  removePage();
  lead.stop();
  await new Promise<void>(closed => server.close(() => closed()));
  store.close();
  if (!keep) {
    const { rmSync } = await import("node:fs");
    // A background check can still be writing its last file as the server closes (ENOTEMPTY): Node's own bounded
    // retry for exactly that, so Ctrl-C never ends the demo on an error.
    rmSync(sandbox, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    if (!json) write("Sandbox deleted.");
  } else if (!json) {
    write(`Sandbox kept at ${sandbox} — reopen it any time: toolroll serve --db ${join(sandbox, "orders.db")}`);
    write("For your own project, run `toolroll` in its folder.");
  }
  return 0;
}

/**
 * `contract` is the machine contract, stated by the machine: the envelope
 * version and the capability tokens an agent consumer can feature-detect on.
 * Behaviors, not versions — consumers ignore tokens they do not recognize.
 */
/** contract's EXACT flags — consulted below and compared by the command
 * guide's tests (arc-5 review, finding 5). */
export const CONTRACT_FLAGS = ["json", "commands"] as const;

function runContractCommand(argv: readonly string[], write: Write): number {
  const json = argv.includes("--json");
  // Exact parsing (arc-5 review, finding 5): unknown flags and stray
  // positionals refuse instead of being silently ignored.
  for (const argument of argv) {
    const bad = (message: string): number => {
      write(json ? envelopeJson({ ok: false, command: "contract", reason: "usage", message }) : message);
      return USAGE_EXIT;
    };
    if (!argument.startsWith("-")) return bad(`\`toolroll contract\` takes no arguments — flags: ${CONTRACT_FLAGS.map(one => `--${one}`).join(" ")}`);
    const name = argument.replace(/^--?/, "");
    if (name === "h" || name === "help") return bad(`\`toolroll contract [--commands] [--json]\``);
    if (!(CONTRACT_FLAGS as readonly string[]).includes(name)) return bad(`unknown option ${argument} for \`contract\``);
  }
  const commands = argv.includes("--commands");

  if (commands) {
    if (json) {
      write(envelopeJson({
        ok: true,
        command: "contract",
        schemaVersion: SURFACE_SCHEMA_VERSION,
        notes: SURFACE_NOTES,
        commands: COMMAND_GUIDE,
      }));
      return 0;
    }
    write(`toolroll declared command guide — schema v${SURFACE_SCHEMA_VERSION}`);
    write("");
    write(`authority: ${SURFACE_NOTES.authority}`);
    write(`flags: ${SURFACE_NOTES.flags}`);
    write(`reasons: ${SURFACE_NOTES.reasons}`);
    write("");
    const agentRows = COMMAND_GUIDE.filter(row => row.agentMayInvoke);
    const operatorRows = COMMAND_GUIDE.filter(row => !row.agentMayInvoke);
    write("Agent surface:");
    for (const row of agentRows) {
      const name = row.invocation === "" ? "(no verb)" : row.invocation;
      write(`  ${name.padEnd(18)} ${row.synopsis}  [${row.mutation}]`);
      for (const flag of row.flags ?? []) {
        write(`      --${flag.name}${flag.takesValue ? " <value>" : ""}  ${flag.meaning}`);
      }
      if (row.notableReasons !== undefined && row.notableReasons.length > 0) {
        write(`      reasons: ${row.notableReasons.join(", ")}`);
      }
    }
    write("");
    write("Operator ceremonies and infrastructure — an agent must not invoke");
    write("these, even when credentials are within reach; the credential IS the");
    write("person:");
    for (const row of operatorRows) write(`  ${row.invocation.padEnd(18)} ${row.synopsis}`);
    return 0;
  }

  if (json) {
    write(envelopeJson({ ok: true, command: "contract", capabilities: [...CAPABILITIES] }));
    return 0;
  }
  write(`toolroll machine contract — envelope v${ENVELOPE_VERSION}`);
  write("");
  write("Every --json answer is one envelope on stdout: { envelopeVersion, ok,");
  write("command, ... } — failures add a stable `reason` token and a human");
  write("`message`. Consumers must ignore keys and capabilities they do not");
  write("recognize.");
  write("");
  write("Capabilities:");
  for (const capability of CAPABILITIES) write(`  ${capability}`);
  write("");
  write("`contract --commands` dumps the declared command guide.");
  return 0;
}

/**
 * The machine-readable envelope. Remote state is folded into each repository
 * rather than sitting in a parallel map, so a consumer never has to join two
 * collections to answer "what is happening in this repo" — and `remoteRead`
 * says whether the absence of pull requests means none or means we did not ask.
 */
function renderJson(
  repos: readonly RepoSnapshot[],
  roots: readonly string[],
  missingRoots: readonly string[],
  now: Date,
  remote?: RemoteMap,
): string {
  const withRemote = repos.map(repo => {
    const state = remote?.get(repo.path);
    return {
      ...repo,
      pulls: state?.pulls ?? [],
      issues: state?.issues ?? [],
      // Per repository, not only at the top level. An empty `pulls` means
      // three different things — none open, not asked, or asked and failed —
      // and a consumer should not have to join two parts of the envelope to
      // find out which.
      pullsRead: state?.pullsRead ?? false,
      issuesRead: state?.issuesRead ?? false,
      remoteSkipped: state?.skipped ?? false,
      remoteProblems: state?.problems ?? [],
    };
  });

  return envelopeJson({
    ok: true,
    command: "scan",
    scannedAt: now.toISOString(),
    roots,
    missingRoots,
    remoteRead: remote !== undefined,
    repos: withRemote,
  });
}

/**
 * Whether this module is the program being run, rather than an import.
 *
 * Node resolves a module to its real path while argv[1] keeps whatever name it
 * was invoked by, so a symlinked `toolroll` on PATH compares unequal to
 * itself unless both sides are resolved. Getting this wrong is silent: the
 * command runs, prints nothing, and exits 0.
 */
export function isDirectInvocation(
  moduleUrl: string,
  entry: string | undefined,
  toRealPath: (path: string) => string = realpathSync,
): boolean {
  if (entry === undefined) return false;
  try {
    return moduleUrl === pathToFileURL(toRealPath(entry)).href;
  } catch {
    return false;
  }
}

/**
 * Node prints `ExperimentalWarning: SQLite is an experimental feature` to
 * stderr the first time the store is opened. One line is fair warning; one
 * line per invocation, in a dispatch loop that runs the command thousands of
 * times overnight, is a log nobody can read.
 *
 * It is filtered here and nowhere else. This runs only when the CLI is the
 * program — a process it legitimately owns — so importing any of these modules
 * as a library still leaves the host's warnings exactly as they were. The
 * mechanism matters too: wrapping `process.emitWarning`, which is what Node's
 * own experimental notice goes through, leaves every `warning` listener anyone
 * else registered working normally. An earlier attempt swapped the listeners
 * themselves and quietly made everybody's `once` permanent.
 */
function hushExperimentalSqlite(): void {
  const original = process.emitWarning.bind(process);
  process.emitWarning = ((warning: unknown, ...rest: unknown[]) => {
    const type = typeof rest[0] === "string" ? rest[0] : (rest[0] as { type?: string })?.type;
    const text = warning instanceof Error ? warning.message : String(warning);
    if (type === "ExperimentalWarning" && text.includes("SQLite")) return;
    (original as (...args: unknown[]) => void)(warning, ...rest);
  }) as typeof process.emitWarning;
}

/** `toolroll --remote [--profile <name>] [--tui-binary <path>]`: launch the native TUI directly against a central
 * server using the saved private API-token profile (never opens the local SQLite database). */
async function runRemoteTuiCommand(argv: readonly string[], write: Write, connectOptions: ConnectOptions): Promise<number> {
  let profileName: string | undefined;
  let devBinary: string | null = null;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--help" || arg === "-h") {
      write("toolroll --remote [--profile <name>]\n  Open the terminal workbench connected to your saved central Toolroll server.\n  Connect first with: toolroll connect <https://origin> --browser");
      return 0;
    }
    if (arg === "--profile" || arg === "--tui-binary") {
      const next = argv[++i];
      if (!next || next.startsWith("--")) {
        write(`${arg} needs a value.`);
        return 2;
      }
      if (arg === "--profile") profileName = next;
      else devBinary = next;
      continue;
    }
    write(`Unknown option for --remote: ${arg}`);
    return 2;
  }
  let profile: ReturnType<typeof centralProfile>;
  try { profile = centralProfile(connectOptions, profileName); } catch (error) {
    write(error instanceof Error ? error.message : "Could not read saved remote profile.");
    return 2;
  }
  if (profile === null) {
    write("No central server connected yet. Run: toolroll connect <https://origin> --browser");
    return 2;
  }
  if (!profile.apiToken) {
    write("Remote terminal mode requires an API token (so_...). Reconnect with --token-stdin or --token-file.");
    return 2;
  }
  if (!profile.origin.startsWith("https://")) {
    write("Remote terminal mode requires an HTTPS origin (for example over Tailscale HTTPS).");
    return 2;
  }
  let workspaceId = profile.workspaceId;
  let recoveryGeneration = profile.recoveryGeneration;
  if (workspaceId === undefined || recoveryGeneration === undefined) {
    const probed = await probeTerminalConnection(profile, connectOptions);
    if (probed === null) {
      write(`Could not verify ${profile.origin}/engine/connection with your saved API token.`);
      return 1;
    }
    workspaceId = probed.workspace.id;
    recoveryGeneration = probed.workspace.recoveryGeneration;
    saveCentralBinding(connectOptions, profile.name, { workspaceId, recoveryGeneration, label: probed.workspace.label });
  }
  const { engineContractDigest } = await import("./contracts/engine-api.js");
  const { chooseOrRebuildTuiBinary, formatCentralBootstrapPayload, runTuiBinary } = await import("./tui-launch.js");
  const chosen = await chooseOrRebuildTuiBinary({
    env: process.env,
    screenReader: false,
    platform: process.platform,
    arch: process.arch,
    contract: engineContractDigest(),
    devBinary,
    write,
  });
  if (!chosen.ok) {
    write(`Could not start the terminal workbench: ${chosen.why}.`);
    return 1;
  }
  const payload = formatCentralBootstrapPayload({
    origin: profile.origin,
    workspaceId,
    recoveryGeneration,
    account: profile.account,
    token: profile.token,
  });
  const origin = profile.origin;
  const openUrl = async (path: string): Promise<string> => {
    const target = new URL(path, origin).href;
    return (await import("./operate.js")).openBrowser(target) ? `Opened ${target} in your browser.` : `Open ${target} in a browser.`;
  };
  const ended = await runTuiBinary({
    binary: chosen.binary,
    identity: chosen.identity,
    link: payload,
    project: null,
    session: {
      owned: () => false,
      openBrowser: async (page?: string) => openUrl(page?.startsWith("/t/") === true && /^\/t\/[A-Za-z0-9_-][A-Za-z0-9_.-]{0,127}$/.test(page) ? page : page === "projects" ? "/projects" : page === "lead-providers" ? "/settings/lead#lead-config" : page === "standing-directions" ? "/settings/agents#standing-directions" : "/"),
      list: async () => [],
      detail: async () => null,
      decide: async () => ({ ok: false, words: "Approvals open in your browser." }),
      addTask: async () => ({ ok: false, words: "Handled by remote CLI." }),
      steer: async () => ({ ok: false, words: "Handled by remote CLI." }),
      revise: async () => ({ ok: false, words: "Handled by remote CLI." }),
      complete: async () => ({ ok: false, words: "Handled by remote CLI." }),
      stop: async () => ({ ok: false, words: "Handled by remote CLI." }),
    } as unknown as import("./tui-contract.js").TuiSession,
  });
  return ended === "central-unavailable" || ended === "changed" ? 1 : 0;
}

/** The process entry the bin calls: the SQLite notice hushed, the exit code set. */
export async function runCliProcess(argv: readonly string[]): Promise<void> {
  hushExperimentalSqlite();
  // Before anything runs: Toolroll's own programs come only from folders no build can write (program-folders.ts).
  await startPrograms(argv);
  // Warn once per start when this Node's SQLite lacks the WAL-reset fix (node-floor-entry.ts).
  (await import("./node-floor-entry.js")).nodeFloorEntry(argv);
  process.exitCode = await main(argv);
}

if (isDirectInvocation(import.meta.url, process.argv[1])) {
  void runCliProcess(process.argv.slice(2));
}
