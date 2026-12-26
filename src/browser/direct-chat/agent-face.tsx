import { ProviderMark, providerKey } from "../components/provider-mark.js";
import { ChatMark } from "../live-reply.js";

export function AgentFace({ provider, size = "sm" }: { provider?: string | undefined; size?: "sm" | "lg" }) {
  const key = providerKey(provider ?? "");
  if (!key) return <ChatMark />;
  // Preserve the original hook even where the artwork now distinguishes the two agents.
  const hook = key === "antigravity" ? "gemini" : key;
  return (
    <span className={size === "lg" ? "dc-face dc-face--lg" : "dc-face"} data-agent-face={hook} aria-hidden="true">
      <ProviderMark provider={key} size={size === "lg" ? 22 : 13} />
    </span>
  );
}
