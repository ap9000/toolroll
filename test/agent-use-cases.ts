import type { ProviderId } from "../src/contracts/provider.js";
import type { Phase } from "../src/provider.js";
import type { Run, ChatProviderId } from "../src/store.js";

export const uses = {
  detect: "Detect and show sign-in state", plan: "Plan", scout: "Research", build: "Build and hand off",
  repair: "Correct a bad handoff", review: "Automatic review", lead: "Lead with tools",
  chat: "Direct Chat", stop: "Stop a chat", resume: "Continue a chat", queue: "Queue a chat message", steer: "Send a note during a build",
  question: "Ask and receive an answer", helpers: "Live helpers", commands: "Live commands and output",
  tools: "Offer project tools to builds", chatTools: "Offer project tools in chat", secret: "Secret card", auth: "Pause once and recover after sign-in",
  limit: "Wait for plan reset", crash: "Missing or crashed at start", offline: "Offline failure",
  usage: "Record usage", cost: "Price metered work", model: "Select model", effort: "Select effort",
  skills: "Share skills in chat", investigate: "Read-only investigation", correction: "Correct a plan",
};
export type Use = keyof typeof uses;
export const roles = { builder: "build", reviewer: "review", planner: "plan", repair: "repair", scout: "scout" } as const satisfies Record<Run["role"], Use>;
export const phases = ["plan", "build", "repair", "review"] as const satisfies readonly Phase[];
export const leads = {
  "claude-subscription": "claude", "codex-subscription": "codex", "gemini-subscription": "gemini",
  "grok-subscription": "grok", "openrouter-api": "openrouter", "anthropic-api": "claude",
} as const satisfies Record<ChatProviderId, ProviderId>;

const works = <T extends Use>(test: T) => ({ status: "works", test } as const);
const unavailable = (reason: string) => ({ status: "not offered", reason } as const);
const gap = (at: `src/${string}.ts:${number}`, symptom: string) => ({ status: "gap", at, symptom } as const);
type Row = { [K in Use]: ReturnType<typeof works<K>> | ReturnType<typeof unavailable> | ReturnType<typeof gap> };

const keychain = gap("src/agent-fence.ts:1410", "On a Mac a read-only turn can ask you to sign in again while builds still work.");
const login = gap("src/exhaustion.ts:57", "An authentication request can fail the task without pausing it or showing a sign-in notice.");
const full = unavailable("Builds and repairs only. Choose Claude or Codex to plan or research.");
const noReview = unavailable("Cannot isolate a reviewer. Choose Claude or Codex for review.");
const noLead = unavailable("No Lead connection. Choose a supported Lead in Settings.");
const noSecret = unavailable("No private card in this chat. Use a Claude or Codex chat for secrets.");
const noHelpers = unavailable("No separate helper stream is recorded. Follow the main run.");
const noLimit = unavailable("No plan reset reading. A failed turn follows normal failure handling.");
const noCost = unavailable("Usage is self-reported. No verified dollar total is shown.");
const noEffort = unavailable("No reliable task effort setting. The selected model uses its default.");
const common = {
  detect: works("detect"), build: works("build"), repair: works("repair"), chat: works("chat"),
  stop: works("stop"), resume: works("resume"), queue: works("queue"), steer: works("steer"), question: works("question"),
  tools: works("tools"), chatTools: works("chatTools"), crash: works("crash"), offline: works("offline"), usage: works("usage"),
  model: works("model"), skills: works("skills"), helpers: noHelpers, cost: noCost,
  secret: noSecret, commands: works("commands"), effort: works("effort"),
};
const native = {
  ...common, plan: works("plan"), correction: works("correction"), review: works("review"), scout: works("scout"),
  cost: works("cost"), investigate: works("investigate"), lead: works("lead"), limit: works("limit"), auth: works("auth"),
};
const acp = {
  ...common, plan: full, correction: full, review: noReview, scout: full, investigate: works("investigate"),
  lead: noLead, auth: login, limit: noLimit,
};
export const matrix: Record<ProviderId, Row> = {
  claude: { ...native, plan: keychain, scout: keychain, correction: keychain, investigate: keychain,
    helpers: works("helpers"), secret: works("secret") },
  codex: { ...native, secret: works("secret") },
  openrouter: { ...native, effort: noEffort, limit: noLimit },
  gemini: { ...native, chatTools: gap("src/agent-thread/chat-tools.ts:35", "Gemini chats started before the Antigravity check lack project tools. Check Gemini and start a new chat."), limit: noLimit, review: noReview, effort: noEffort,
    commands: gap("src/live-records.ts:865", "The command finishes without showing its output.") },
  pi: { ...acp, auth: works("auth"),
    commands: gap("src/live-records.ts:1094", "The task log can omit both the command and its output.") },
  antigravity: { ...acp, limit: works("limit") },
  grok: { ...acp, lead: works("lead") },
  opencode: acp, cursor: acp, cline: acp, qwen: acp, goose: acp, copilot: acp, kiro: acp, amp: acp, droid: acp,
};

export const cases = Object.keys(uses) as Use[];
export const agents = Object.keys(matrix) as ProviderId[];

export function page(): string {
  const notes = new Map<string, string>();
  const table = (values: string[]) => "| " + values.join(" | ") + " |";
  const groups = new Map<string, ProviderId[]>();
  for (const id of agents) {
    const key = JSON.stringify(matrix[id]);
    groups.set(key, [...groups.get(key) ?? [], id]);
  }
  const columns = [...groups.values()];
  const lines = [
    "# Agent use cases", "",
    "Generated from [the table](../test/agent-use-cases.ts) by `node --import tsx -e 'import(\"./test/agent-use-cases.ts\").then(m => process.stdout.write(m.page()))' > docs/USE_CASES.md`.",
    "", "✓ works in the [offline contract](../src/agent-use-cases.slow.test.ts) for that agent and row. G marks a gap. – means not offered. Numbers refer to notes below.",
    "", "OpenRouter supplies models to Codex. New Gemini chats use Antigravity after its check. Existing agy chats can stay on agy. Claude includes the Anthropic API for Lead.",
    "The contract checks launch and reply formats. ACP agents share the recorded v1 protocol. Effort requires an advertised variant. Sign-in can show unknown where the agent provides no status check.",
    "Access checks inspect the launch policy and fixture sign-ins. Tool checks cover selection and launch settings. The test runs without installed agents, OS sandbox enforcement or a live tool server.",
    "Metered builds use reported cost or catalogue prices. Subscription use can be unpriced. ACP usage is the agent’s own report.",
    "", table(["Use case", ...columns.map(group => group.length > 1 ? "Other ACP" : group[0]!)]),
    table(["---", ...columns.map(() => ":---:")]),
    ...cases.map(key => table([uses[key], ...columns.map(group => {
      const one = matrix[group[0]!][key];
      if (one.status === "works") return "✓";
      const note = one.status === "gap" ? `${one.symptom} [${one.at}](../${one.at.replace(":", "#L")})` : one.reason;
      if (!notes.has(note)) notes.set(note, (one.status === "gap" ? "G" : "–") + (notes.size + 1));
      return notes.get(note)!;
    })])),
    "", ...columns.filter(group => group.length > 1).map(group => "Other ACP includes " + group.join(", ") + "."),
    "", ...[...notes].map(([note, mark]) => `- **${mark}** ${note}`), "",
  ];
  return lines.join("\n");
}
