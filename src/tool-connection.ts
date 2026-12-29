import { scrubIntegrationText } from "./integration-text.js";
import { ACCESS, signedIn } from "./oauth-names.js";
import type { ProjectTool, ToolTest } from "./project-tools.js";

export const CONNECTION_WORDS = {
  unchecked: "Not checked yet", connected: "Connected", "sign-in": "Sign in again", unreachable: "Can't reach it", "not-connected": "Not connected",
} as const;
export type ConnectionState = keyof typeof CONNECTION_WORDS;
export const SIGN_IN_NEXT = "Sign in again on the Integrations page";
export const KEY_REFUSED = "It refused the sign-in. Check the secret's value.";

export function connectionState(tool: ProjectTool, names?: readonly string[]): ConnectionState | null {
  if (!signedIn(tool.spec)) return null;
  if (names && !names.includes(ACCESS)) return "not-connected";
  return checkedState(tool.lastTest);
}

export function checkedState(test: ToolTest | null): ConnectionState {
  if (!test) return "unchecked";
  if (test.ok === true) return "connected";
  if (test.connection === "sign-in" || test.problem === KEY_REFUSED) return "sign-in";
  return test.connection === "not-connected" ? "not-connected" : "unreachable";
}

export function connectionNext(state: ConnectionState): string | null {
  if (state === "connected") return null;
  if (state === "sign-in") return SIGN_IN_NEXT;
  if (state === "not-connected") return "Connect on the Integrations page";
  return state === "unchecked" ? "Check the connection on the Integrations page" : "Check again on the Integrations page";
}

// Older checks saved the typed-key instruction even for a browser sign-in.
export function normalizeCheck(test: ToolTest | null, spec: ProjectTool["spec"], failure?: { at: string; problem: string }): ToolTest | null {
  if (!signedIn(spec)) return test;
  if (failure && (!test || failure.at > test.at || (test.ok && failure.at === test.at))) {
    const refused = failure.problem.includes(KEY_REFUSED) || failure.problem.includes(SIGN_IN_NEXT);
    const good = test?.ok ? test.at : test?.lastSuccessAt;
    return { at: failure.at, ok: false, tools: [], connection: refused ? "sign-in" : "unreachable",
      ...(test?.renewalFailedAt ? { renewalFailedAt: test.renewalFailedAt } : {}), ...(good ? { lastSuccessAt: good } : {}),
      problem: refused ? SIGN_IN_NEXT : scrubIntegrationText(failure.problem) };
  }
  if (test?.problem === KEY_REFUSED) return { ...test, connection: "sign-in", problem: SIGN_IN_NEXT };
  return test?.problem ? { ...test, problem: scrubIntegrationText(test.problem) } : test;
}

export function toolStanding(tool: ProjectTool, secretsSet: readonly string[]): { ready: boolean; words: string } {
  const state = connectionState(tool, secretsSet);
  if (state) return { ready: state === "connected", words: CONNECTION_WORDS[state] };
  const missing = tool.spec.secrets.filter(one => !one.optional && !secretsSet.includes(one.name)).map(one => one.name);
  if (missing.length > 0) return { ready: false, words: `Needs ${missing.join(", ")}` };
  if (tool.lastTest === null) return { ready: true, words: "Not tested yet" };
  if (!tool.lastTest.ok) return { ready: false, words: "Last test failed" };
  return { ready: true, words: `Working · ${tool.lastTest.tools.length} tool${tool.lastTest.tools.length === 1 ? "" : "s"}` };
}
