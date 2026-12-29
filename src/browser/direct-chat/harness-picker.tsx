/** Quiet inline Agent · Model · Effort picker for the Direct Chat composer bar, plus its unready-agent fix note. */
import { ProviderMark } from "../components/provider-mark.js";
import type { BrowserDirectChatAgent, BrowserDirectChatModelItem } from "../views/extra-types.js";
import { effortWords } from "../../claude-efforts.js";

/** An agent's fix on a line of its own: the command to run, and any words after it outside the code. */
function FixCommand({ fix }: { fix: string }) {
  const found = [fix.indexOf(", "), fix.indexOf(" (")].filter(at => at > 0);
  const at = found.length === 0 ? -1 : Math.min(...found);
  const command = at === -1 ? fix : fix.slice(0, at);
  return <span className="block">Run <code className="k-mono wrap-anywhere">{command}</code>{at === -1 ? "" : `${fix.slice(at)}.`}</span>;
}

export function DirectChatProviderFix({
  agents,
  provider,
}: {
  agents: readonly BrowserDirectChatAgent[];
  provider: string;
}) {
  const chosen = agents.find(a => a.id === provider);
  if (chosen === undefined || chosen.reason === null) return null;
  return (
    <p className="k-note dc-provider-fix" id="dc-agent-fix" data-direct-chat-provider-fix="">
      {chosen.reason}{chosen.fix !== null && <FixCommand fix={chosen.fix} />}
    </p>
  );
}

export function DirectChatHarnessPicker({
  agents,
  models,
  provider,
  modelId,
  effort,
  disabled,
  onSelect,
}: {
  agents: readonly BrowserDirectChatAgent[];
  models: readonly BrowserDirectChatModelItem[];
  provider: string;
  modelId: string;
  effort: string;
  disabled?: boolean;
  onSelect: (next: { provider: string; modelId: string; effort: string }) => void;
}) {
  const providerModels = models.filter(m => m.provider === provider);
  const chosen = agents.find(a => a.id === provider);
  const unready = chosen !== undefined && !chosen.ready;
  const said = chosen !== undefined && chosen.reason !== null ? chosen : null;
  const currentModel = providerModels.find(m => m.id === modelId) ?? providerModels[0] ?? null;
  const efforts = currentModel?.efforts ?? [];
  const activeEffort = efforts.includes(effort) ? effort : (currentModel?.defaultEffort ?? efforts[0] ?? "");

  return (
    <div className="dc-picker" data-direct-chat-harness-picker="" role="group" aria-label="Agent, model and effort">
      <span className="dc-picker-item">
        {chosen && <ProviderMark provider={chosen.id} size={16} />}
        <select
          id="dc-agent-select"
          className="dc-picker-select dc-picker-select--agent"
          aria-label="Agent"
          data-direct-chat-agents=""
          value={provider}
          disabled={disabled}
          aria-describedby={said !== null ? "dc-agent-fix" : undefined}
          onChange={e => {
            const next = e.target.value;
            if (next === "add-provider") {
              window.open("/settings/agents#providers", "_blank", "noopener");
              return;
            }
            const firstForAgent = models.find(m => m.provider === next);
            onSelect({ provider: next, modelId: firstForAgent?.id ?? "", effort: firstForAgent?.defaultEffort ?? "high" });
          }}
        >
          {agents.map(agent => (
            <option key={agent.id} value={agent.id} data-direct-chat-agent={agent.id} data-direct-chat-agent-ready={agent.ready ? "yes" : "no"}>
              {agent.mark === null ? agent.label : `${agent.label} (${agent.mark})`}
            </option>
          ))}
          <option value="add-provider">Add a provider…</option>
        </select>
      </span>
      <span className="dc-picker-sep" aria-hidden="true">·</span>
      <span className="dc-picker-item dc-picker-item--model">
        <select
          id="dc-model-select"
          className="dc-picker-select dc-picker-select--model"
          aria-label="Model"
          data-direct-chat-model-select=""
          value={currentModel?.id ?? modelId}
          disabled={disabled || unready}
          onChange={e => {
            const nextId = e.target.value;
            const opt = providerModels.find(m => m.id === nextId);
            onSelect({ provider, modelId: nextId, effort: opt?.defaultEffort ?? effort });
          }}
        >
          {providerModels.length > 0 ? (
            providerModels.map(m => <option key={m.id} value={m.id}>{m.label}</option>)
          ) : (
            <option value={modelId || "default"}>{modelId || "Default"}</option>
          )}
        </select>
      </span>
      {efforts.length > 0 && (
        <>
          <span className="dc-picker-sep" aria-hidden="true">·</span>
          <span className="dc-picker-item">
            <select
              id="dc-effort-select"
              className="dc-picker-select dc-picker-select--effort"
              aria-label="Effort"
              data-direct-chat-effort-select=""
              value={activeEffort}
              disabled={disabled || unready}
              onChange={e => onSelect({ provider, modelId: currentModel?.id ?? modelId, effort: e.target.value })}
            >
              {efforts.map(eff => <option key={eff} value={eff}>{effortWords(eff)}</option>)}
            </select>
          </span>
        </>
      )}
    </div>
  );
}
