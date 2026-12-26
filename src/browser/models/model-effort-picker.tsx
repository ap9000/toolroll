import { Fragment, useLayoutEffect, useRef, useState } from "react";
import { ProviderMark } from "../components/provider-mark.js";
import { KButton, KFilter, KIcon, KOverlay } from "../ui/kit/index.js";
import { EffortSlider } from "./effort-slider.js";
import { customAgents, fitsStep, initialEffort, matchesChoice, modelGroups, pickerModels, type PickerStep } from "./model-options.js";
import type { CustomAgent, StepChoice, StepModel } from "../../settings-data.js";

export { providerPaths } from "../../design/provider-paths.js";
declare const __SO_MODEL_PICKER__: string;
type PickerProps = {
  custom: CustomAgent[];
  models: StepModel[] | "loading" | "failed";
  onRetry: () => void;
  step: PickerStep;
  value: StepChoice | null;
  startAt: "models" | "effort";
  trigger: HTMLElement | null;
  onApply: (choice: StepChoice) => void;
  onClose: () => void;
};

function choice(model: StepModel, effort: string | null): StepChoice {
  return { provider: model.provider, model: model.id, label: model.label, effort };
}

function ModelList({ models, custom, step, query, value, onApply, onPick }: {
  models: StepModel[];
  custom: CustomAgent[];
  step: PickerStep;
  query: string;
  value: StepChoice | null;
  onApply: PickerProps["onApply"];
  onPick: (model: StepModel, row: HTMLButtonElement) => void;
}) {
  const groups = modelGroups(models, query, step, value);
  const id = query.trim();
  const agents = customAgents(custom, step).filter(({ provider }) =>
    (provider !== "pi" || /^[a-z0-9][a-z0-9._-]{0,63}\/[A-Za-z0-9]/.test(id)) &&
    !models.some(item => item.provider === provider && item.id === id && fitsStep(item, step)));
  const exact = id && /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/.test(id) && agents.length > 0 ? (
    <div className="model-group">
      <h4>Use “{id}” with</h4>
      {agents.map(({ provider, agent }) => (
        <button type="button" key={provider} className="model-option" data-k-close=""
          onClick={() => onApply({ provider, model: id, label: id, effort: null })}>
          <ProviderMark provider={provider} />{agent}
        </button>
      ))}
    </div>
  ) : null;
  if (!groups.length) return exact ?? <p role="status">{id ? "No matching models. Check the model ID." : "No models available."}</p>;
  return <>{groups.map(({ agent, models: rows, disabled }, index) => (
    <Fragment key={JSON.stringify([agent, disabled])}>
      {disabled && !groups[index - 1]?.disabled && (
        <p className="model-reason">{step === "single" ? "Single requires Plan, Build and Review" : `Unavailable for ${step}`}</p>
      )}
      <section className="model-group" aria-label={agent}>
        <h4>{agent}</h4>
        {rows.map(model => {
          const selected = matchesChoice(model, value);
          const hasEffort = model.efforts.length > 1;
          return (
            <button type="button" className="model-option" key={JSON.stringify([model.provider, model.id])}
              data-provider={model.provider} data-model={model.id}
              disabled={disabled} aria-current={selected || undefined} data-k-close={hasEffort ? undefined : ""}
              onClick={event => hasEffort ? onPick(model, event.currentTarget) : onApply(choice(model, model.efforts[0] ?? null))}>
              <ProviderMark provider={model.provider} />
              <span>{model.label}
                {rows.some(item => item !== model && item.label === model.label) && <small>{model.id}</small>}
              </span>
              {selected && <KIcon name="check" />}
              {hasEffort && !disabled && <KIcon name="back" small className="model-next" />}
            </button>
          );
        })}
      </section>
    </Fragment>
  ))}
    {exact && <details><summary>Use exact ID…</summary>{exact}</details>}
  </>;
}

export function ModelEffortPicker({ models, custom, onRetry, step, value, startAt, trigger, onApply, onClose }: PickerProps) {
  const [query, setQuery] = useState("");
  const [page, setPage] = useState<"models" | "direct" | "picked">(startAt === "effort" ? "direct" : "models");
  const [draft, setDraft] = useState<StepChoice | null>(null);
  const panel = useRef<HTMLDivElement>(null);
  const previous = useRef<HTMLButtonElement | null>(null);
  const list = Array.isArray(models) ? models : [];
  // Re-resolve the identity and allowed levels against live data, including after a retry.
  const candidate = draft ?? (startAt === "effort" ? value : null);
  const model = candidate && pickerModels(list, candidate).find(item => matchesChoice(item, candidate) && fitsStep(item, step) && item.efforts.length > 1);
  const effort = model && initialEffort(model, candidate);
  const editing = page !== "models" && !!model;
  const status = Array.isArray(models) ? "ready" : models;
  const touch = window.matchMedia("(pointer: coarse), (max-width: 760px)").matches;

  useLayoutEffect(() => {
    const root = panel.current;
    if (!root) return;
    const row = previous.current ?? root.querySelector<HTMLButtonElement>('button[aria-current="true"]:enabled');
    const target = editing ? root.querySelector<HTMLElement>('[role="slider"]')
      : previous.current || touch ? row ?? root : root.querySelector<HTMLElement>("input, button");
    (target ?? root).focus({ preventScroll: true });
    if (!editing) {
      row?.scrollIntoView({ block: "nearest" });
      previous.current = null;
    }
  }, [editing, status, touch]);

  useLayoutEffect(() => {
    if (!editing || page !== "picked") return;
    // The kit closes on document capture. Intercept only this topmost picker's back action.
    function back(event: KeyboardEvent) {
      if (event.key !== "Escape" || event.isComposing || panel.current?.closest("[inert]")) return;
      event.preventDefault();
      event.stopPropagation();
      setPage("models");
    }
    window.addEventListener("keydown", back, true);
    return () => window.removeEventListener("keydown", back, true);
  }, [editing, page]);

  return (
    <KOverlay kind="popover" title={editing ? "Effort" : "Models"} trigger={trigger} onClose={onClose}>
      <div className="model-picker" tabIndex={-1} ref={node => {
        panel.current = node;
        // The kit chooses its initial focus before our layout effect. Keep the keyboard closed.
        node?.toggleAttribute("autofocus", touch || editing);
      }}>
        <style>{typeof __SO_MODEL_PICKER__ === "string" ? __SO_MODEL_PICKER__ : ""}</style>
        {editing && <KButton className="model-back" lead="back" variant="ghost" label="Models" onClick={() => setPage("models")} />}
        {status !== "ready" ? (
          <div className="model-status" role="status">
            {models === "loading" ? "Loading models…" : <>
              Couldn’t load models.
              <KButton label="Try again" onClick={onRetry} />
            </>}
          </div>
        ) : (
          <div className="model-pages">
            <div className="model-list" inert={editing}>
              <KFilter label="Search models" value={query} onChange={setQuery} />
              <div className="model-results">
                <ModelList models={list} custom={custom} step={step} query={query} value={value} onApply={onApply}
                  onPick={(item, row) => {
                    previous.current = row;
                    setDraft(choice(item, initialEffort(item, value)));
                    setPage("picked");
                  }} />
              </div>
            </div>
            {model && effort && (
              <div className="model-effort" inert={!editing}>
                <div className="model-name"><ProviderMark provider={model.provider} size={22} />{model.label}</div>
                <EffortSlider key={JSON.stringify([model.provider, model.id])} efforts={model.efforts} value={effort}
                  onChange={level => setDraft(choice(model, level))} />
                <KButton label="Apply" variant="primary" data-k-close="" onClick={() => onApply(choice(model, effort))} />
              </div>
            )}
          </div>
        )}
      </div>
    </KOverlay>
  );
}
