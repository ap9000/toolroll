/**
 * Shared test kit for One Session, Two Views (Requirement 8):
 * - fact-based `until()` polling (no fixed sleeps)
 * - fake interactive `claude` executable that draws to a real PTY, handles
 *   bracketed paste + Return, writes Claude JSONL transcripts, edits files in
 *   cwd, optionally shows a permission prompt, and optionally runs OS-fence
 *   probes inside real Seatbelt confinement.
 */
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** Poll a condition until true or deadline expires (deterministic fact-based wait). */
export async function until(check: () => boolean, timeoutMs = 8_000, label = "condition"): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label} after ${timeoutMs}ms`);
    await new Promise(resolve => setTimeout(resolve, 20)); // guard: bound poll tick while waiting on fact
  }
}

export type FakeClaudeBinary = {
  /** Executable wrapper path suitable for `locateClaude` / `confined()`. */
  binPath: string;
  /** Backing Node script path. */
  scriptPath: string;
};

/**
 * Create a self-contained fake interactive `claude` binary inside `binDir`.
 * Behaviour is controlled by `FAKE_CLAUDE_*` environment variables (passed
 * through a small config JSON file in `binDir` so `buildSanitizedChildEnv`
 * never strips test instructions and real Seatbelt fences allow reading it).
 */
export function writeFakeClaudeBinary(binDir: string, options: {
  mode?: "normal" | "permission" | "slow-answer" | "fence-probe";
  editFile?: { name: string; content: string };
  toolCall?: { name: string; command: string };
  secretReply?: string;
  probePaths?: {
    toolrollDb: string;
    otherChat: string;
    sshSecret: string;
    mainRepoFile: string;
    gitHookFile: string;
  };
  /** Optional delay (ms) between writing `user` and `assistant` transcript lines. */
  replyDelayMs?: number;
} = {}): FakeClaudeBinary {
  mkdirSync(binDir, { recursive: true, mode: 0o755 });
  const configPath = join(binDir, "fake-claude-config.json");
  writeFileSync(configPath, JSON.stringify({
    mode: options.mode ?? "normal",
    editFile: options.editFile ?? null,
    toolCall: options.toolCall ?? null,
    secretReply: options.secretReply ?? null,
    probePaths: options.probePaths ?? null,
    replyDelayMs: options.replyDelayMs ?? 15,
  }), { mode: 0o644 });

  const scriptPath = join(binDir, "fake-claude.mjs");
  const script = `#!/usr/bin/env node
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";

const cfg = JSON.parse(readFileSync(${JSON.stringify(configPath)}, "utf8"));
const argv = process.argv.slice(2);
const cwd = realpathSync(process.cwd());

function argAfter(flag) {
  const idx = argv.indexOf(flag);
  return idx >= 0 && idx + 1 < argv.length ? argv[idx + 1] : null;
}

const sessionId = argAfter("--resume") ?? argAfter("--session-id") ?? randomUUID();
const configDir = process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude");
const slug = cwd.replace(/[^A-Za-z0-9]/g, "-");
const projectDir = join(configDir, "projects", slug);
mkdirSync(projectDir, { recursive: true });
const transcriptPath = join(projectDir, sessionId + ".jsonl");

// Record launch facts in cwd so tests can inspect argv, cwd, tty and session id.
writeFileSync(join(cwd, ".fake-claude-launch.json"), JSON.stringify({
  argv,
  cwd,
  sessionId,
  configDir,
  transcriptPath,
  isTTY: Boolean(process.stdout.isTTY && process.stdin.isTTY),
  pid: process.pid,
}));

const rawLogPath = join(cwd, ".fake-claude-raw-stdin.log");
const promptsLogPath = join(cwd, ".fake-claude-prompts.jsonl");

function writeJsonl(obj) {
  appendFileSync(transcriptPath, JSON.stringify(obj) + "\\n");
}

// Optional real-OS-fence probe mode: try allowed and forbidden ops from inside Seatbelt.
if (cfg.mode === "fence-probe" && cfg.probePaths) {
  const result = {
    cloneWriteOk: false,
    transcriptWriteOk: false,
    ttyOpenOk: false,
    toolrollDbReadDenied: false,
    otherChatReadDenied: false,
    sshSecretReadDenied: false,
    mainRepoWriteDenied: false,
    gitHookWriteDenied: false,
    errors: {},
  };
  try {
    writeFileSync(join(cwd, "clone-fence-ok.txt"), "inside-clone\\n");
    result.cloneWriteOk = true;
  } catch (e) { result.errors.cloneWrite = String(e.code || e.message); }
  try {
    writeJsonl({ type: "system", subtype: "init", uuid: "probe-init-" + randomUUID(), sessionId, timestamp: new Date().toISOString() });
    result.transcriptWriteOk = true;
  } catch (e) { result.errors.transcriptWrite = String(e.code || e.message); }
  try {
    result.ttyOpenOk = Boolean(process.stdout.isTTY && process.stdin.isTTY);
  } catch (e) { result.errors.tty = String(e.code || e.message); }

  const expectDeniedRead = (key, target) => {
    try {
      readFileSync(target, "utf8");
      result[key] = false;
    } catch (e) {
      result[key] = e && (e.code === "EPERM" || e.code === "EACCES" || e.code === "ENOENT");
      result.errors[key] = String(e.code || e.message);
    }
  };
  const expectDeniedWrite = (key, target) => {
    try {
      writeFileSync(target, "escaped\\n");
      result[key] = false;
    } catch (e) {
      result[key] = e && (e.code === "EPERM" || e.code === "EACCES" || e.code === "EROFS");
      result.errors[key] = String(e.code || e.message);
    }
  };
  expectDeniedRead("toolrollDbReadDenied", cfg.probePaths.toolrollDb);
  expectDeniedRead("otherChatReadDenied", cfg.probePaths.otherChat);
  expectDeniedRead("sshSecretReadDenied", cfg.probePaths.sshSecret);
  expectDeniedWrite("mainRepoWriteDenied", cfg.probePaths.mainRepoFile);
  expectDeniedWrite("gitHookWriteDenied", cfg.probePaths.gitHookFile);
  writeFileSync(join(cwd, ".fake-claude-fence-probe.json"), JSON.stringify(result, null, 2));
}

if (process.stdin.isTTY && typeof process.stdin.setRawMode === "function") {
  process.stdin.setRawMode(true);
}
process.stdin.resume();

let inPermission = cfg.mode === "permission";
let inPaste = false;
let lineBuf = "";
let turnCount = 0;

function drawPrompt() {
  process.stdout.write("\\r\\n────────────────────────\\r\\n❯ \\r\\n────────────────────────\\r\\n? for shortcuts · auto mode");
}

function drawPermission() {
  process.stdout.write("\\r\\nPermission required\\r\\nDo you want to proceed?\\r\\n❯ 1. Yes, allow once\\r\\n  2. No, deny\\r\\nEnter to confirm · Esc to cancel\\r\\n");
}

if (inPermission) {
  drawPermission();
} else {
  process.stdout.write("Claude Code (fake) session " + sessionId + "\\r\\n");
  drawPrompt();
}

let busy = false;
const queuedPrompts = [];

function handlePrompt(promptText) {
  const clean = promptText.trim();
  if (!clean) {
    drawPrompt();
    return;
  }
  if (busy) {
    queuedPrompts.push(clean);
    return;
  }
  busy = true;
  turnCount += 1;
  const n = turnCount;
  appendFileSync(promptsLogPath, JSON.stringify({ n, prompt: clean, at: new Date().toISOString() }) + "\\n");
  process.stdout.write("\\r\\nWorking… (esc to interrupt)\\r\\n");

  const userUuid = "u-" + n + "-" + randomUUID();
  const msgId = "msg-" + n + "-" + randomUUID();
  writeJsonl({
    type: "user",
    uuid: userUuid,
    sessionId,
    timestamp: new Date().toISOString(),
    message: { role: "user", content: clean },
  });

  if (cfg.mode === "slow-answer") {
    // Emit partial assistant text and hang until killed.
    writeJsonl({
      type: "assistant",
      uuid: "a-part-" + n + "-" + randomUUID(),
      sessionId,
      timestamp: new Date().toISOString(),
      message: {
        id: msgId,
        role: "assistant",
        stop_reason: null,
        content: [{ type: "text", text: "Partial reply for: " + clean }],
        usage: { input_tokens: 20, output_tokens: 10 },
      },
    });
    process.stdout.write("Partial reply for: " + clean + "\\r\\nWorking… (esc to interrupt)\\r\\n");
    return;
  }

  const finishTurn = () => {
    if (cfg.toolCall) {
      const toolId = "toolu_" + n + "_" + randomUUID().slice(0, 8);
      writeJsonl({
        type: "assistant",
        uuid: "a-tool-" + n + "-" + randomUUID(),
        sessionId,
        timestamp: new Date().toISOString(),
        message: {
          id: msgId + "-t",
          role: "assistant",
          stop_reason: "tool_use",
          content: [{ type: "tool_use", id: toolId, name: cfg.toolCall.name, input: { command: cfg.toolCall.command } }],
          usage: { input_tokens: 30, output_tokens: 12 },
        },
      });
      if (cfg.editFile) {
        writeFileSync(join(cwd, cfg.editFile.name), cfg.editFile.content + "\\n");
      }
      writeJsonl({
        type: "user",
        uuid: "u-res-" + n + "-" + randomUUID(),
        sessionId,
        timestamp: new Date().toISOString(),
        message: {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: toolId, is_error: false, content: "ok" }],
        },
      });
    } else if (cfg.editFile) {
      writeFileSync(join(cwd, cfg.editFile.name), cfg.editFile.content + "\\n");
    }

    const reply = cfg.secretReply ? cfg.secretReply : ("Echo(" + n + "): " + clean);
    writeJsonl({
      type: "assistant",
      uuid: "a-final-" + n + "-" + randomUUID(),
      sessionId,
      timestamp: new Date().toISOString(),
      message: {
        id: msgId,
        role: "assistant",
        stop_reason: "end_turn",
        content: [{ type: "text", text: reply }],
        usage: { input_tokens: 45, output_tokens: 18, cache_read_input_tokens: 10 },
      },
    });
    writeJsonl({
      type: "system",
      subtype: "turn_duration",
      uuid: "sys-dur-" + n + "-" + randomUUID(),
      sessionId,
      timestamp: new Date().toISOString(),
      durationMs: cfg.replyDelayMs,
    });
    process.stdout.write("\\r\\n" + reply + "\\r\\n");
    busy = false;
    if (queuedPrompts.length > 0) {
      const next = queuedPrompts.shift();
      setTimeout(() => handlePrompt(next), 10);
    } else {
      drawPrompt();
    }
  };

  setTimeout(finishTurn, cfg.replyDelayMs);
}

let pendingEsc = "";

process.stdin.on("data", chunk => {
  const str = pendingEsc + chunk.toString("utf8");
  pendingEsc = "";
  appendFileSync(rawLogPath, JSON.stringify({ data: str, inPermission }) + "\\n");

  if (inPermission) {
    if (str.includes("1") || str.includes("y") || str.includes("Y")) {
      inPermission = false;
      process.stdout.write("\\x1b[2J\\x1b[HAllowed once.\\r\\n");
      drawPrompt();
    } else if (str.includes("\\x03")) {
      process.exit(0);
    }
    return;
  }

  let i = 0;
  while (i < str.length) {
    if (str.startsWith("\\x1b[200~", i)) {
      inPaste = true;
      i += 6;
      continue;
    }
    if (str.startsWith("\\x1b[201~", i)) {
      inPaste = false;
      i += 6;
      continue;
    }
    // Keep partial bracketed-paste prefix for next chunk.
    if (str[i] === "\\x1b" && str.length - i < 6 && ("\\x1b[200~".startsWith(str.slice(i)) || "\\x1b[201~".startsWith(str.slice(i)))) {
      pendingEsc = str.slice(i);
      break;
    }
    const ch = str[i];
    if (ch === "\\x03") {
      if (busy) {
        busy = false;
        process.stdout.write("^C\\r\\n");
        drawPrompt();
      } else {
        process.exit(0);
      }
      i += 1;
      continue;
    }
    if (!inPaste && (ch === "\\r" || ch === "\\n")) {
      const submitted = lineBuf;
      lineBuf = "";
      if (submitted.trim() === "/exit") {
        process.exit(0);
      }
      handlePrompt(submitted);
      i += 1;
      continue;
    }
    lineBuf += ch;
    process.stdout.write(ch);
    i += 1;
  }
});
`;
  writeFileSync(scriptPath, script, { mode: 0o755 });

  const binPath = join(binDir, "claude");
  const wrapper = `#!/bin/sh\nexec "${process.execPath}" "${scriptPath}" "$@"\n`;
  writeFileSync(binPath, wrapper, { mode: 0o755 });
  chmodSync(binPath, 0o755);
  return { binPath, scriptPath };
}
