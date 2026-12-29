import { ACCESS, signedIn } from "./oauth-names.js";
import type { ProjectTool, ToolTest } from "./project-tools.js";

export const CONNECTION_WORDS = {
  connected: "Connected", "sign-in": "Sign in again", unreachable: "Can't reach it", "not-connected": "Not connected",
} as const;
export type ConnectionState = keyof typeof CONNECTION_WORDS;
export const SIGN_IN_NEXT = "Sign in again on the Integrations page";
export const KEY_REFUSED = "It refused the sign-in. Check the secret's value.";

export function connectionState(tool: ProjectTool, names?: readonly string[]): ConnectionState | null {
  if (!signedIn(tool.spec)) return null;
  const test = tool.lastTest;
  if (test?.connection) return test.connection;
  if (test?.problem === KEY_REFUSED) return "sign-in";
  if (names && !names.includes(ACCESS)) return "not-connected";
  return test && !test.ok ? "unreachable" : "connected";
}

// Older checks saved the typed-key instruction even for a browser sign-in.
export function normalizeCheck(test: ToolTest | null, spec: ProjectTool["spec"]): ToolTest | null {
  return test?.problem === KEY_REFUSED && signedIn(spec) ? { ...test, connection: "sign-in", problem: SIGN_IN_NEXT } : test;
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
