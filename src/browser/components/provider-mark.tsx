import { providerPaths } from "../../design/provider-paths.js";

export function providerKey(provider: string): string {
  const key = provider.trim().toLowerCase();
  if (key.startsWith("claude")) return "claude";
  if (key.startsWith("codex") || key === "openai") return "codex";
  return key;
}

const aliases = new Map([["anthropic", "claude"], ["google", "gemini"], ["cursor-agent", "cursor"]]);

/** Imported by the lazy views only. The surrounding control supplies the name and ink. */
export function ProviderMark({ provider, size = 16 }: { provider: string; size?: number }) {
  const id = providerKey(provider);
  const key = aliases.get(id) ?? id;
  const path = Object.hasOwn(providerPaths, key) ? providerPaths[key] : undefined;
  return (
    <svg aria-hidden="true" focusable="false" width={size} height={size}
      viewBox={key === "droid" ? "0 0 10 11" : "0 0 24 24"} fill="currentColor">
      {path ? <path fillRule="evenodd" d={path} /> : (
        <text x="12" y="19" textAnchor="middle" fontSize="19" fontWeight="600">
          {Array.from(key)[0]?.toUpperCase() ?? "?"}
        </text>
      )}
    </svg>
  );
}
