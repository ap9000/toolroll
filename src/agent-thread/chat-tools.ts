/**
 * Direct Chat's project tools (docs/every-agent-plan.md step 4): every chat agent that can take them is handed the same
 * servers a build of that agent is, through the builders' own preparation (project-tools.ts prepareChatTools) and
 * delivery (deliverTools). The broker alone holds a tool's secrets; the agent gets its address and a token for this
 * turn. Who prepares them owns them: the host for Claude, Codex and Pi (as it owns Claude's network proxy), the turn's own
 * process for an ACP agent (acp-turn.ts), so a console restart doesn't take them from a live turn.
 */
import { homedir } from "node:os";
import type { LaunchFence } from "../agent-fence.js";
import { linuxFenceAvailable, macosFenceAvailable } from "../agent-fence.js";
import type { ProviderId } from "../contracts/provider.js";
import { confined } from "../exec.js";
import { noToolsArgs, prepareChatTools, projectToolsOf, recordChatToolsWithheld, RunSignInError, toolServerFor, type ChatToolStore, type ChatToolTurn, type ToolContainment, type ToolLaunchArgs, type ToolServerStore } from "../project-tools.js";
import { ALL_CREDENTIAL_ENV } from "../provider.js";
import type { BrokerOptions } from "../tool-broker.js";
import { isAcpChatProvider, type DirectChatProvider } from "./providers.js";

/** How a Direct Chat agent's turn is handed the project's tools: through a builder's delivery, or not yet, saying why. */
export type ChatToolRoute = { via: ProviderId } | { notYet: string };

/**
 * Chat parity: each Direct Chat agent and how its turns take the project's tools. An agent missing here fails the type
 * check. Gemini's own chat runs `agy -p`, which isn't the Gemini CLI builds are handed tools through, and Toolroll has
 * no way yet to give it servers; Gemini over ACP (`agy acp`) takes them at session/new. Pi's chat takes them as its builds
 * do (step 6): Toolroll's own extension named with `--extension`, reading the turn's tools file (TOOLROLL_PI_TOOLS). Pi
 * chat runs outside the OS fence (it resumes the person's own Pi sessions), so, as for Codex chat, a local tool with
 * sign-in details is left out (project-tools.ts secretToolRefusal) and web tools go through the broker.
 */
export function chatToolRoute(provider: DirectChatProvider): ChatToolRoute {
  // OpenRouter chat is Codex on OpenRouter, handed its tools exactly as an OpenRouter build is (project-tools.ts).
  if (provider === "claude" || provider === "codex" || provider === "pi" || provider === "openrouter") return { via: provider };
  if (isAcpChatProvider(provider)) return { via: provider };
  // A Gemini chat gets them inside Toolroll's sandbox once Gemini is checked here (agent-thread/gemini-chat.ts).
  if (provider === "gemini") return { notYet: "This Gemini chat runs in the Antigravity CLI's own sandbox, where Toolroll can't hand it project tools. Check Gemini once with `toolroll agents check antigravity --model` followed by one of its models, then start a new Gemini chat to use them" };
  const unknown: never = provider;
  throw new Error(`No tool route for ${String(unknown)}.`);
}

/** The OS fence this computer gives a fenced chat turn (none when it can't make one): what decides which local tools may
 * hold secrets in a process the agent could otherwise read (project-tools.ts secretToolRefusal). */
export function chatContainment(fenced: boolean): ToolContainment {
  return { platform: process.platform, fence: !fenced ? "none" : macosFenceAvailable() ? "macos-sandbox" : linuxFenceAvailable() ? "linux-bubblewrap" : "none" };
}

/** How a chat's local tool servers start: inside the tool-server fence (project-tools.ts toolServerFor), never bare where
 * one is required, and never reading what the chat's agent writes (its clone and Git folder). */
async function chatBroker(store: ToolServerStore & Pick<ChatToolStore, "projectTools">, repo: string, untrusted: readonly string[], env: NodeJS.ProcessEnv): Promise<BrokerOptions> {
  // Only a local server needs a fence: a project of web tools alone never waits on making one.
  const local = projectToolsOf(store, repo).some(one => one.spec.transport !== "http");
  const server = local ? await toolServerFor(store, repo, { untrusted }) : { problem: "This tool's server wasn't expected to start here." };
  const fence: LaunchFence | null = "problem" in server ? null : server.fence;
  return {
    env, omitEnv: ALL_CREDENTIAL_ENV,
    // A tool server starts in a folder the chat can't write, and never runs the chat's own bytes.
    cwd: homedir(), untrusted,
    wrap: () => fence === null ? null : (file, args, cwd) => confined(file, args, { ...fence, ...(cwd === undefined ? {} : { cwd }) }),
    unwrapped: () => "problem" in server ? server.problem : null,
  };
}

/**
 * One chat turn's tools, for its agent: prepared and recorded through the builders' path, or — when that agent can't take
 * them yet — none, recorded with why. A turn whose sign-ins couldn't be kept doesn't start (`refused`); any other failure
 * starts it with none, as a build does.
 */
export async function chatTurnTools(store: ChatToolStore & ToolServerStore, turn: ChatToolTurn & { agent: DirectChatProvider }, input: { untrusted: readonly string[]; containment: ToolContainment; env?: NodeJS.ProcessEnv; now: Date; home?: string }): Promise<ToolLaunchArgs | { refused: string } | null> {
  const route = chatToolRoute(turn.agent);
  if ("notYet" in route) {
    try { recordChatToolsWithheld(store, turn, route.notYet, input.now); } catch { /* the turn goes on with none either way */ }
    return null;
  }
  try {
    const broker = await chatBroker(store, turn.repo, input.untrusted, input.env ?? process.env);
    return await prepareChatTools(store, turn, route.via, { now: input.now, containment: input.containment, broker, ...(input.home === undefined ? {} : { home: input.home }) });
  } catch (error) {
    if (error instanceof RunSignInError) return { refused: error.message.replace(/\brun\b/g, "turn") };
    return noToolsArgs(route.via);
  }
}
