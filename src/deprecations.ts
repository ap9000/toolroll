/** Only coding sessions still carry a console notice. The old central CLI verbs stay removed. */
export type Deprecated = "session";
type Removed = "team" | "session";

const NEXT_STEP: Record<Removed, string> = {
  team: "Leads are managed in Agents → Leads.",
  session: "Queue work with `toolroll task add`.",
};

export const DEPRECATED_PAGE: Record<Deprecated, string> = {
  session: "Coding sessions are deprecated and will be removed in the next minor release. Queue work as a task instead.",
};

const CENTRAL_LEAD_ACTIONS = ["list", "create", "update", "member", "transfer"];
const CENTRAL_CHAT_FLAGS = ["--profile", "--lead", "--conversation", "--authorize", "--terms-digest", "--request-id"];

/** The removed command an invocation names, as `{ named, kind }`; null when it is a live command. `chat`/`brief`
 * without --local went to the central service whenever a profile was saved (`savedProfile`, asked only then): that
 * invocation is removed too, never quietly run against this computer's lead instead. */
export function removedCommand(argv: readonly string[], savedProfile: () => boolean = () => false): { named: string; kind: Removed } | null {
  const [first, second] = argv;
  const verb = () => argv.slice(1).find(arg => !arg.startsWith("-")) ?? "";
  if (first === "session") return { named: `session ${verb()}`.trim(), kind: "session" };
  if (first === "conversation") return { named: `conversation ${verb()}`.trim(), kind: "team" };
  if (first === "lead" && second !== "token" && second !== "say" && argv.some(arg => arg === "--profile" || CENTRAL_LEAD_ACTIONS.includes(arg))) return { named: `lead ${verb()}`.trim(), kind: "team" };
  if ((first === "chat" || first === "brief") && argv.some(arg => CENTRAL_CHAT_FLAGS.includes(arg))) return { named: `${first} --conversation`, kind: "team" };
  if ((first === "chat" || first === "brief") && !argv.includes("--local") && savedProfile()) return { named: `${first} --conversation`, kind: "team" };
  return null;
}

/** The one line a removed command answers with. */
export function removedMessage(named: string, kind: Removed): string {
  return `\`toolroll ${named}\` was removed. ${NEXT_STEP[kind]}`;
}
