/** Small circular provider mark (22px, monochrome tokens only) beside an agent's name. */
import { ChatMark } from "../live-reply.js";

function providerKey(provider: string | undefined): string {
  const raw = (provider ?? "").trim().toLowerCase();
  if (raw === "antigravity" || raw === "gemini") return "gemini";
  if (raw.startsWith("claude")) return "claude";
  if (raw.startsWith("codex") || raw === "openai") return "codex";
  if (raw === "pi") return "pi";
  if (raw === "openrouter") return "openrouter";
  return raw;
}

export function AgentFace({ provider, size = "sm" }: { provider?: string | undefined; size?: "sm" | "lg" }) {
  const key = providerKey(provider);
  const cls = size === "lg" ? "dc-face dc-face--lg" : "dc-face";
  if (key === "claude") {
    return (
      <span className={cls} data-agent-face="claude" aria-hidden="true">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
          <path d="M12 4v16M4 12h16M6.34 6.34l11.32 11.32M17.66 6.34 6.34 17.66" />
        </svg>
      </span>
    );
  }
  if (key === "codex") {
    return (
      <span className={cls} data-agent-face="codex" aria-hidden="true">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
          <polygon points="12 3 19.8 7.5 19.8 16.5 12 21 4.2 16.5 4.2 7.5" />
          <circle cx="12" cy="12" r="3" />
        </svg>
      </span>
    );
  }
  if (key === "gemini") {
    return (
      <span className={cls} data-agent-face="gemini" aria-hidden="true">
        <svg viewBox="0 0 24 24" fill="currentColor">
          <path d="M12 3c.7 4.9 4.1 8.3 9 9-4.9.7-8.3 4.1-9 9-.7-4.9-4.1-8.3-9-9 4.9-.7 8.3-4.1 9-9Z" />
        </svg>
      </span>
    );
  }
  if (key === "pi") {
    return (
      <span className={cls} data-agent-face="pi" aria-hidden="true">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <path d="M5 7h14M9 7v11M15 7v8c0 1.7.8 2.5 2 2.5" />
        </svg>
      </span>
    );
  }
  if (key === "openrouter") {
    return (
      <span className={cls} data-agent-face="openrouter" aria-hidden="true">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <circle cx="6" cy="12" r="2.5" />
          <circle cx="18" cy="7" r="2.5" />
          <circle cx="18" cy="17" r="2.5" />
          <path d="M8.5 11.2 15.5 8M8.5 12.8 15.5 16" />
        </svg>
      </span>
    );
  }
  if (key !== "") {
    return (
      <span className={cls} data-agent-face={key} aria-hidden="true">
        <span className="dc-face-letter">{key.charAt(0).toUpperCase()}</span>
      </span>
    );
  }
  return <ChatMark />;
}
