/** Included verbatim in every new approval. Historical profiles retain their original terms. */
export const COMPUTER_ACCESS = "The agent can use this computer and the network. It can’t access Toolroll’s own data.";
export const APPROVE_AGAIN = "Toolroll no longer limits what this task can reach. Approve it again.";
export const checkLaunchWords = (level: "sign-ins" | "unsandboxed" | "sandboxed") => level === "sign-ins"
  ? "Project checks can use your model and GitHub sign-ins and send them to any website."
  : "Project checks can use this computer and the network.";

export const USE_TOOLROLL_GUARD = process.platform !== "win32";

type ProfileTerms = { fencePolicy?: number };
type LaunchTerms =
  | { profile: ProfileTerms; chain?: readonly { profile: ProfileTerms }[]; approvedProfile?: ProfileTerms | null }
  | { flow: number }
  | { flexible: number; network: string }
  | { open: boolean; loopback: string }
  | { launch: { network?: { policy: { mode: string } } | { via: number[] }; writes?: string; readOnlyWorkspace?: boolean;
      sandbox?: { readDeny: readonly string[]; machLookup: readonly string[] } } }
  | { grants: { network?: { mode: string }; writes?: unknown; machLookup?: readonly string[] } };

/** Only use decoded profiles. The strict decoder rejects a current version mixed with retired limits.
 * Direct Chat signs no standing access terms. Its one-use handoff still has to match what will run. */
export function promisedLimit(terms: LaunchTerms): boolean {
  if (!USE_TOOLROLL_GUARD) return false;
  if ("flow" in terms) return terms.flow !== 3;
  if ("flexible" in terms) return terms.flexible !== 2 || terms.network !== "open";
  if ("open" in terms) return !terms.open || terms.loopback !== "any";
  if ("launch" in terms) {
    const { network, writes, sandbox, readOnlyWorkspace } = terms.launch;
    return !!network && ("via" in network || network.policy.mode !== "open")
      || writes === "workspace" && !readOnlyWorkspace || !!sandbox?.readDeny.length || !!sandbox?.machLookup.length;
  }
  if ("grants" in terms) {
    const { network, writes, machLookup } = terms.grants;
    return network !== undefined && network.mode !== "open" || writes !== undefined || !!machLookup?.length;
  }
  return terms.profile.fencePolicy !== 3 || ("approvedProfile" in terms && terms.approvedProfile?.fencePolicy !== 3)
    || !!terms.chain?.some(entry => entry.profile.fencePolicy !== 3);
}
