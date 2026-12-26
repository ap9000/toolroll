import { useContext, useEffect, useRef, useState, type FormEvent } from "react";
import type { ModelsMenus, ModelsView, StepChoice, StepKey, StepRow } from "../../settings-data.js";
import { editStep, isSingle, resolveSteps, sameAsBuild, sameSizes, singleSteps, sizeChoice, sizeName, stepFields } from "../../step-draft.js";
import { keyed } from "../mutation-key.js";
import { FastOwnerActsContext, LocalStepUpContext, Passwordless, StepUpContext, StepUpField, stepUpReady } from "../ui/index.js";
import { KActs, KButton, KDock, KIcon, KNote, KSeg, useKMenu } from "../ui/kit/index.js";
import { HiddenPostForm } from "../views/settings-form.js";

declare const __SO_MODEL_STEPS__: string;
type Picker = typeof import("./model-effort-picker.js");
type Target = { step: StepKey | "single"; size?: string; value: StepChoice | null; startAt: "models" | "effort"; trigger: HTMLElement };
const modes = [{ key: "single", label: "Single" }, { key: "steps", label: "By step" }];
const names = { plan: "Plan", build: "Build", repair: "Repair", review: "Review", single: "All steps" };
const effortName = (value: string | null) => !value ? "Auto" : value === "xhigh" ? "Extra high" : value[0]!.toUpperCase() + value.slice(1);

export function ModelSteps({ view }: { view: ModelsView }) {
  const { scope, steps, canManage } = view;
  const localStepUp = useContext(LocalStepUpContext);
  const fastActs = useContext(FastOwnerActsContext);
  const passwordless = useContext(Passwordless);
  const stepUp = useContext(StepUpContext);
  const modeSwitch = useRef<HTMLDivElement>(null);
  const [ready, setReady] = useState(false);
  useEffect(() => setReady(true), []);
  const edit = ready && canManage;
  const menu = useKMenu();
  const [draft, setDraft] = useState(steps);
  const [single, setSingle] = useState(() => isSingle(steps));
  const [problem, setProblem] = useState("");
  const [dismissed, setDismissed] = useState(false);
  const [saving, setSaving] = useState(false);
  const [password, setPassword] = useState("");
  const [target, setTarget] = useState<Target | null>(null);
  const [picker, setPicker] = useState<Picker | null>(null);
  const [list, setList] = useState<ModelsMenus | "loading" | "failed" | null>(null);
  const build = draft.find(row => row.key === "build")!;
  const strong = build.slots.find(slot => slot.key === "build-strong");
  const builder = target?.size ? strong?.own ?? strong?.installation ?? build.effective : build.effective;
  const repairProvider = target?.step === "repair" ? builder?.provider : null;
  const project = scope.value !== "installation";
  const fields = stepFields(draft);
  const dirty = canManage && JSON.stringify(fields) !== JSON.stringify(stepFields(steps));
  const offer = edit && !dirty && !dismissed ? view.reviewSuggestion : null;
  const readyToSave = stepUpReady("models-agent", "", { fastActs, passwordless, ...(stepUp && { stepUp }), ...(localStepUp && { localStepUp }) });
  const choices = typeof list === "object" ? list : null;

  // Keep the draft in memory on refusal. Only the form's own fields travel to the guarded save.
  async function save(event: FormEvent<HTMLFormElement>) {
    if (event.defaultPrevented) return;
    event.preventDefault();
    if (!dirty || saving) return;
    const body = new URLSearchParams();
    for (const [key, value] of new FormData(event.currentTarget)) {
      if (typeof value === "string" && key !== "toolroll-key") body.append(key, value);
    }
    await submit(body);
  }
  async function submit(body: URLSearchParams, dismiss = false) {
    if (saving) return;
    setSaving(true);
    setPassword("");
    setProblem("");
    try {
      const result = await fetch(dismiss ? "/settings/models/not-now" : "/settings/models/agent", {
        method: "POST", body, credentials: "same-origin", headers: keyed({ accept: "text/html" }),
      });
      const url = new URL(result.url);
      if (url.origin !== location.origin || url.pathname !== "/settings/models" || !result.redirected) throw Error();
      const refusal = url.searchParams.get("problem");
      if (refusal) setProblem(refusal);
      else if (result.ok && url.searchParams.has("said")) {
        if (dismiss) {
          setDismissed(true);
          setSaving(false);
          return;
        }
        if (url.pathname === location.pathname && url.search === location.search) location.reload();
        else location.assign(url.href + "#choice");
        return;
      } else throw Error();
    } catch {
      setProblem(dismiss ? "Couldn’t dismiss the suggestion. Try again." : "Couldn’t confirm the save. Reload to check the saved models.");
    }
    setSaving(false);
  }

  function useSuggestion() {
    if (!offer || saving) return;
    setProblem("");
    const { model, provider } = offer;
    // Change just the routine row, even when a strong reviewer currently matches it.
    setDraft(resolveSteps(steps.map(row => row.key === "review" ? { ...row, own: { model, provider, label: model, effort: null } } : row)));
    setSingle(false);
    if (readyToSave) void submit(new URLSearchParams({ csrf: view.csrf, scope: scope.value, digest: scope.digest, review: provider + "|" + model }));
  }

  function load() {
    setList("loading");
    void Promise.all([
      import("./model-effort-picker.js").then(module => setPicker(module)),
      fetch(`/settings/models/menus?scope=${encodeURIComponent(scope.value)}`, { credentials: "same-origin", headers: { accept: "application/json" } })
        .then(async response => {
          if (!response.ok) throw Error();
          const data: ModelsMenus = await response.json();
          if (data.scope !== scope.value || !Array.isArray(data.models) || !Array.isArray(data.custom)) throw Error();
          return data;
        }),
    ]).then(([, data]) => setList(data), () => setList("failed"));
  }
  function open(next: Target) {
    setTarget(next);
    if (!list) load();
  }
  function change(step: Target["step"], choice: StepChoice | null, size?: string) {
    if (step === "single" && choice) setSingle(true);
    setDraft(step === "single" ? singleSteps(draft, choice) : editStep(draft, step, choice, size));
  }
  function cancel() {
    setProblem("");
    setDraft(steps);
    setSingle(isSingle(steps));
    setPassword("");
  }
  function renderRow(row: StepRow) {
    const step = single ? "single" : row.key;
    const name = names[step];
    const value = row.effective;
    const label = value?.label ?? "Choose a model";
    const model = value && choices?.models.find(item => item.provider === value.provider && item.id === value.model);
    const levels = value && (model?.efforts ?? view.savedEfforts[`${value.provider}|${value.model}`]);
    const effort = effortName(value?.effort ?? null);
    const path = value && (picker?.providerPaths ?? view.marks)[value.provider];
    const follows = !single && row.follows !== "installation" && value && row.follows;
    const description = follows ? `Same as ${names[follows]}` : null;
    const face = <>
      {path && <svg aria-hidden="true" width="16" height="16" viewBox={value?.provider === "droid" ? "0 0 10 11" : "0 0 24 24"} fill="currentColor"><path fillRule="evenodd" d={path} /></svg>}
      <span>{label}</span>
    </>;
    const options: { label: string; act: (trigger: HTMLElement) => void }[] = [];
    if (value?.effort) options.push({ label: "Automatic effort", act: () => change(step, { ...value, effort: null }) });
    if (step === "repair" && !follows && build.effective) {
      options.push({ label: "Same as Build", act: () => setDraft(sameAsBuild(draft)) });
    }
    if ((single ? draft.some(item => item.own) : row.own) && (project || step !== "repair")) {
      options.push({ label: project ? "Use installation setting" : "Clear", act: () => {
        if (!single) return change(step, null);
        const inherited = singleSteps(draft, null);
        setDraft(inherited);
        setSingle(isSingle(inherited));
      } });
    }
    if (!single) {
      for (const slot of row.slots) {
        const label = sizeName(slot.key);
        options.push({ label: step === "review" ? `${label}…` : `${label} tasks…`, act: trigger =>
          open({ step, size: slot.key, value: sizeChoice(row, slot.key, build), startAt: "models", trigger }) });
      }
      if (row.sizes.length || row.slots.some(item => item.own)) {
        options.push({ label: step === "review" ? "Use routine reviewer" : "Same for every size", act: () => setDraft(sameSizes(draft, row.key)) });
      }
    }
    return <div key={step} className="step-row" data-model-step={step}>
      <div className="step-title">{name}{description && <small>{description}</small>}</div>
      {edit ? <button type="button" className="step-choice" aria-label={`${name} model: ${label}`} title={value?.model}
        aria-haspopup="dialog" onClick={e => open({ step, value, startAt: "models", trigger: e.currentTarget })}>{face}</button>
        : <span className="step-choice">{face}</span>}
      {!!levels?.length && (edit && levels.length > 1
        ? <button type="button" className="step-effort" aria-label={`${name} effort: ${effort}`} aria-haspopup="dialog"
            onClick={e => open({ step, value, startAt: "effort", trigger: e.currentTarget })}>{effort}</button>
        : <span className="step-effort">{effort}</span>)}
      {edit && options.length > 0 && <button className="step-more" type="button" aria-haspopup="dialog" aria-label={`More options for ${name}`}
        onClick={e => {
          const trigger = e.currentTarget;
          menu(trigger, name, options.map(item => ({ label: item.label, act: () => item.act(trigger) })));
        }}><KIcon name="more" /></button>}
      {!single && row.sizes.length > 0 && <small>{row.sizes.map(({ label, choice }) =>
        `${label}: ${choice.label}${choice.effort ? " · " + effortName(choice.effort) : ""}`).join(" · ")}</small>}
    </div>;
  }

  const card = <>
    <style>{typeof __SO_MODEL_STEPS__ === "string" ? __SO_MODEL_STEPS__ : ""}</style>
    {canManage && <div className="step-mode" ref={modeSwitch}>
      <KSeg label="Models for new tasks" current={single ? "single" : "steps"} items={modes} onChange={key => {
        if (key === "single" && !single) {
          if (isSingle(draft)) return setSingle(true);
          const choice = [build, ...draft].map(row => row.effective).find(item => item && view.singleProviders.includes(item.provider));
          if (!choice) return open({ step: "single", startAt: "models", value: null, trigger: modeSwitch.current!.querySelector("button")! });
          setDraft(singleSteps(draft, choice));
        }
        setSingle(key === "single");
      }} />
    </div>}
    <div className="step-card">{single ? renderRow(build) : draft.map(renderRow)}</div>
  </>;
  if (!canManage) return card;
  return <>
    <HiddenPostForm id="models-agent" action="/settings/models/agent" className="models-editor"
      onSubmit={event => { void save(event); }} inert={saving} aria-busy={saving}
      hiddenFields={{ scope: scope.value, digest: scope.digest, ...fields }}>
      {card}
      {offer && <>
        <KNote>{offer.words}</KNote>
        {readyToSave && view.reroutable?.fast && <KNote>Waiting tasks move to this model and need your approval again.</KNote>}
        <KActs>
          <KButton label={offer.action} onClick={useSuggestion} />
          <KButton variant="ghost" label="Dismiss" onClick={() => void submit(new URLSearchParams({ csrf: view.csrf, id: "review-default" }), true)} />
        </KActs>
      </>}
      {dirty && <>
        {single && steps.some(row => row.sizes.length || row.slots.some(slot => slot.own)) &&
          <KNote>Single replaces the separate models for small and large or risky tasks.</KNote>}
        <KNote>{view.reroutable?.fast
          ? "Waiting tasks move to these models and need your approval again. Running and claimed tasks keep theirs."
          : "Waiting, running and claimed tasks keep the models they were filed with until you re-route them."}</KNote>
      </>}
      {problem && <div role="alert">{problem}</div>}
      <div className="step-proof" hidden={!dirty && localStepUp === undefined}>
        <StepUpField proof="models-agent" id="models-agent-pw" value={password} onChange={setPassword} />
      </div>
      {dirty && <KActs>
        <KDock><KButton variant="primary" type="submit" label="Save models" busy={saving && "Saving…"} /></KDock>
        <KButton variant="ghost" label="Cancel" onClick={cancel} />
      </KActs>}
    </HiddenPostForm>
    {target && (picker ? <picker.ModelEffortPicker {...target}
      models={choices?.models.filter(item => !repairProvider || item.provider === repairProvider) ?? (list === "failed" ? "failed" : "loading")}
      custom={choices?.custom.filter(item => !repairProvider || item.provider === repairProvider) ?? []} onRetry={load} onClose={() => setTarget(null)}
      onApply={choice => change(target.step, choice, target.size)} /> :
      <div role="status">{list === "failed" ? <>Couldn’t open models. <KButton label="Try again" onClick={load} /></> : "Loading models…"}</div>)}
  </>;
}
