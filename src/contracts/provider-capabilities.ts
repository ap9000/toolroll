/**
 * Typed per-provider capability discovery for Direct Chat (RM-SLASH): what one provider says it can do, as read from
 * its own stream (Claude's `system`/`init` event, Codex app-server `model/list` and `skills/list`, an ACP agent's
 * `available_commands_update`), or from the built-in defaults when nothing was discovered. Every field is optional on
 * the wire, so older clients keep reading the chat detail response unchanged.
 */

type ProviderCapabilitySource = "live" | "cached" | "default";

export type ProviderCommandCapability = {
  name: string;
  description: string;
  argsHint?: string | null;
  /** An interactive CLI screen Direct Chat can't show; it opens in the terminal view instead. */
  opensInTerminal?: boolean;
};

export type ProviderModelCapability = {
  id: string;
  label: string;
  efforts?: string[];
  defaultEffort?: string | null;
};

export type ProviderCapabilities = {
  provider: string;
  source: ProviderCapabilitySource;
  commands?: ProviderCommandCapability[];
  models?: ProviderModelCapability[];
  skills?: ProviderCommandCapability[];
  discoveredAt?: string | null;
};
