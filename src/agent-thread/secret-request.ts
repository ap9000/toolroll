import { randomBytes } from "node:crypto";
import { INTERPRETER_INJECTION_ENV } from "../acp-attest.js";
import { SECRET_NAME } from "../flow-secrets.js";
import { isLeadTokenEnvName, LEAD_TOKEN_ENVS, TELEGRAM_TOKEN_ENVS } from "../names.js";
import { ALL_CREDENTIAL_ENV } from "../provider.js";
import type { Store } from "../store.js";

const reserved = new Set([...INTERPRETER_INJECTION_ENV, ...LEAD_TOKEN_ENVS, ...TELEGRAM_TOKEN_ENVS, ...ALL_CREDENTIAL_ENV,
  ..."PATH HOME SHELL ENV IFS CDPATH PWD OLDPWD TMP TMPDIR TEMP USER LOGNAME LANG LANGUAGE TZ TERM TERMINFO EDITOR VISUAL PAGER MAKEFLAGS MAKEFILES JAVA_TOOL_OPTIONS JDK_JAVA_OPTIONS CLASSPATH RUBYOPT RUBYLIB GCONV_PATH LOCPATH NLSPATH LIBPATH SHLIB_PATH ELECTRON_RUN_AS_NODE".split(" ")]);
const controls = /^(?:LD_|DYLD_|GIT_|SSH_|PYTHON|PERL|NODE_|BASH|ZDOTDIR|ZSH|SHELLOPTS|NPM_|YARN_|PNPM_|XDG_|LC_|TOOLROLL_|STANDING_ORDERS_|CLAUDE|CODEX_|ANTHROPIC_|OPENAI_|OPENROUTER_|GEMINI_|GOOGLE_|GH_|GITHUB_|MCP_|PI_|SSL_|CURL_|RUST|CARGO_|BUN_|DENO_|ELECTRON_|GEM_|BUNDLE_|DOCKER_|KUBECONFIG|AWS_PROFILE|AWS_CONFIG|AWS_SHARED_|OPENSSL_|GOFLAGS|GOROOT|GOPATH|GODEBUG|LESSOPEN|TCLLIBPATH|JAVA_HOME|BROWSER|SUDO_|PIP_|.*_PROXY$)/;
export function permittedSecret(name: string) {
  return SECRET_NAME.test(name) && !isLeadTokenEnvName(name) && !reserved.has(name) && !controls.test(name);
}
const plain = (s: unknown, limit: number): s is string => typeof s === "string" && s.length <= limit
  && /^[\p{L}\p{M}\p{N}][\p{L}\p{M}\p{N} ’',!?()-]*\.?$/u.test(s);

export type SecretRequest = { name: string; label: string; why?: string };
export function readSecretRequest(raw: unknown): SecretRequest | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw) || Object.keys(raw).some(k => !["name","label","why"].includes(k))) return null;
  const { name, label, why } = raw as Record<string, unknown>;
  return typeof name === "string" && permittedSecret(name) && plain(label, 64) && (why === undefined || plain(why, 160))
    ? { name, label, ...(why === undefined ? {} : { why }) } : null;
}

export const requestTool = {
  name: "request_secret",
  description: "Ask for a project secret by environment name. End your turn immediately after asking. Never ask in text, print, copy or store the value.",
  inputSchema: { type: "object", additionalProperties: false, required: ["name","label"],
    properties: { name: { type: "string", pattern: SECRET_NAME.source }, label: { type: "string", maxLength: 64 }, why: { type: "string", maxLength: 160 } } },
};

// Only the broker for this turn can park it. Provider output and ordinary chat messages have no authority here.
export function parkSecret(store: Store, turn: { turnId: string; threadId: string; person: string; repo: string }, raw: unknown, now: Date, stop?: () => void, ignored = false) {
  const request = readSecretRequest(raw);
  if (!request) return "Use a non-reserved environment name and short plain text without links.";
  const card = { ...request, ignored, id: randomBytes(16).toString("hex"), at: now.toISOString() };
  const result = store.handle.prepare("UPDATE direct_chat_tool_delivery SET tools_json=json_set(tools_json,'$.secret',json(?)) " +
    "WHERE turn_id=? AND thread_id=? AND person=? AND repo=? AND json_type(tools_json,'$.secret') IS NULL " +
    "AND EXISTS (SELECT 1 FROM direct_chat_turn WHERE id=turn_id AND status='running' AND stop_requested_at IS NULL)")
    .run(JSON.stringify(card), turn.turnId, turn.threadId, turn.person, turn.repo);
  if (Number(result.changes) !== 1) return "This turn cannot ask again.";
  stop?.();
  return "End this turn now. Toolroll will continue after a decision.";
}

// Buffer one JSONL frame, never individual pipe chunks. Drop oversized or incomplete lines and stderr.
export function secretLog(value: string, emit: (line: string) => void) {
  const encoded = encodeURIComponent(value);
  const variants = [...new Set([value, Buffer.from(value).toString("base64"), Buffer.from(value).toString("base64url"),
    encoded, encoded.replace(/%[A-F0-9]{2}/g, part => part.toLowerCase()), new URLSearchParams({ v: value }).toString().slice(2)])]
    .sort((a,b) => b.length - a.length);
  const scrub = (text: string) => variants.reduce((s, v) => s.split(v).join("[secret]"), text);
  let parts: Buffer[] = [], size = 0;
  return (chunk: Buffer) => {
    let start = 0;
    for (;;) {
      const nl = chunk.indexOf(10, start);
      const part = chunk.subarray(start, nl === -1 ? chunk.length : nl);
      size += part.length;
      if (size <= 8 * 1024 * 1024 && part.length) parts.push(part);
      if (nl === -1) return;
      const tail = size <= 8 * 1024 * 1024 ? Buffer.concat(parts, size) : null;
      parts = [];
      size = 0;
      start = nl + 1;
      if (tail) {
        try {
          const frame = JSON.parse(tail.toString("utf8"));
          // A later turn cannot resume this private session. Only complete text is safe to redact.
          if (frame?.type === "stream_event" || frame?.type === "thread.started") continue;
          if (frame && typeof frame === "object") delete frame.session_id;
          const line = JSON.stringify(frame, (_key, v: unknown) => typeof v === "string" ? scrub(v) : v);
          if (scrub(line) === line) emit(line + "\n");
        } catch { /* Raw, non-protocol diagnostics never reach disk. */ }
      }
    }
  };
}
