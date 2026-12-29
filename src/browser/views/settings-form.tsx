import React, { useContext, useEffect, useRef, useState } from "react";
import { searchOf, usePagePath } from "../render-env.js";
import { PROOF_INVENTORY, type ProofRow } from "../../settings-proofs.js";
import { keyed } from "../mutation-key.js";
import {
  KActs,
  KButton,
  KChip,
  KDisclose,
  KFacts,
  KFormRow,
  KIcon,
  RowStatusGlyph,
  KInfoLine,
  KInput,
  KLinkButton,
  KNote,
  KNotice,
  KOverlay,
  KRadios,
  KSelect,
  KSwitchInput,
  KTextarea,
  type KButtonProps,
} from "../ui/kit/index.js";
import { FastOwnerActsContext, fastActCovers, isTypedOnlyProof, LocalStepUpContext, Passwordless, PostForm, StepUpContext, StepUpField } from "../ui/index.js";
import type { SettingsBlockItem, SettingsFieldSpec, SettingsFormSpec, SettingsProjectChoice, SettingsSectionBlock } from "./settings-types.js";


/** Resolve the effective form submission URL even if named inputs shadow DOM form properties. */
export function formActionOf(form: HTMLFormElement, submitter: HTMLElement | null): string {
  if (submitter instanceof HTMLButtonElement && submitter.form === form && submitter.hasAttribute("formaction")) {
    return new URL(HTMLButtonElement.prototype.getAttribute.call(submitter, "formaction") ?? "", window.location.href).href;
  }
  return new URL(HTMLFormElement.prototype.getAttribute.call(form, "action") ?? "", window.location.href).href;
}

/** Inline monospace span/code helper matching kit markup. */
export function KCode({ children, className, ...props }: React.HTMLAttributes<HTMLElement>): React.ReactElement {
  return (
    <code className={className ? `k-mono ${className}` : "k-mono"} {...props}>
      {children}
    </code>
  );
}

/** Settings section container matching src/server/kit.ts `settingsSection`. */
export function KSettingsSection({
  id,
  title,
  state,
  lead,
  right,
  tabIndex,
  children,
}: {
  id: string;
  title: React.ReactNode;
  state?: React.ReactNode;
  lead?: React.ReactNode;
  /** One act beside the heading (an Add). */
  right?: React.ReactNode;
  tabIndex?: number | undefined;
  children: React.ReactNode;
}): React.ReactElement {
  return (
    <section className="k-ssec" id={id} data-section={id} tabIndex={tabIndex} aria-labelledby={`${id}-h`}>
      <div className="k-ssec-h">
        <h2 className="k-ssec-t" id={`${id}-h`}>
          {title}
          {state ? <span className="k-ssec-state">{state}</span> : null}
        </h2>
        {right ?? null}
        {lead ? <p className="k-ssec-lead">{lead}</p> : null}
      </div>
      <div className="k-ssec-b">{children}</div>
    </section>
  );
}

/** Settings record row matching src/server/kit.ts `settingsRecord`. */
export function KSettingsRecord({
  title,
  sub,
  when,
  action,
  children,
  ...props
}: Omit<React.HTMLAttributes<HTMLDivElement>, "title"> & {
  title: React.ReactNode;
  sub?: React.ReactNode;
  when?: React.ReactNode;
  action?: React.ReactNode;
  children?: React.ReactNode;
}): React.ReactElement {
  return (
    <div {...props} className={props.className ? `k-srec ${props.className}` : "k-srec"}>
      <div className="k-srec-m">
        <div className="k-srec-t">{title}</div>
        {sub ? <div className="k-srec-s">{sub}</div> : null}
        {when ? <div className="k-srec-w">{when}</div> : null}
      </div>
      {action ? <div className="k-srec-a">{action}</div> : null}
      {children ? <div className="k-srec-more">{children}</div> : null}
    </div>
  );
}

/** PostForm wrapper that injects `<input type="hidden">` fields safely (avoiding DOM `hidden` bool). */
/** A form that is one small submit button (with its hidden fields), in a row of actions with `acts`. */
export function PostButton({ action, fields, acts, ...button }: { action: string; fields?: Readonly<Record<string, string>>; acts?: boolean } & KButtonProps): React.ReactElement {
  const submit = <KButton sm type="submit" {...button} />;
  return <HiddenPostForm action={action} hiddenFields={fields}>{acts ? <KActs>{submit}</KActs> : submit}</HiddenPostForm>;
}

export function HiddenPostForm({
  hiddenFields,
  children,
  ...props
}: Omit<React.ComponentProps<typeof PostForm>, "hidden"> & {
  hiddenFields?: Readonly<Record<string, string>> | undefined;
}): React.ReactElement {
  return (
    <PostForm {...props}>
      {hiddenFields ? Object.entries(hiddenFields).map(([name, value]) => <input key={name} type="hidden" name={name} value={value} />) : null}
      {children}
    </PostForm>
  );
}

/** Stateful radio wrapper for declarative fields (and a hand-built form row). */
export function SettingsRadios({
  name,
  legend,
  initial,
  items,
}: {
  name: string;
  legend: string;
  initial: string;
  items: ReadonlyArray<{ value: string; label: string; text?: string }>;
}): React.ReactElement {
  const [current, setCurrent] = useState(initial);
  return <KRadios name={name} legend={legend} current={current} items={items} onChange={setCurrent} />;
}

/** Shared status banner for ?said= and ?problem= query feedback, in the server's own words (a tool or project name
 * that starts the line keeps its case). */
export function SettingsAnswer({ said, problem }: { said?: string | null; problem?: string | null }): React.ReactElement | null {
  if (problem) return <KNotice>{problem}</KNotice>;
  if (said) return <KInfoLine>{said}</KInfoLine>;
  return null;
}

/** Shared GET project picker (<form method="get">). */
export function SettingsProjectPicker({
  action,
  projects,
  chosen,
  evenOne = false,
}: {
  action: string;
  projects: readonly SettingsProjectChoice[];
  chosen: string;
  evenOne?: boolean;
}): React.ReactElement | null {
  if (projects.length < (evenOne ? 1 : 2)) return null;
  return (
    <form method="get" action={action} className="k-acts k-picker">
      <KSelect name="repo" aria-label="Project" defaultValue={chosen} items={projects.map((one) => [one.repo, one.name] as const)} />
      <KButton sm type="submit" label="Show" />
    </form>
  );
}


/** Render a declarative field spec inside a form. */
function SettingsFieldView({ field }: { field: SettingsFieldSpec }): React.ReactElement {
  if (field.kind === "note") {
    return (
      <KNote>
        {field.text}
        {field.code ? (
          <>
            {" "}
            <KCode>{field.code}</KCode>
          </>
        ) : null}
      </KNote>
    );
  }
  if (field.kind === "facts") { return <KFacts rows={field.rows.map((row) => [row.label, row.mono ? <KCode>{row.value}</KCode> : row.value] as const)} />; }
  if (field.kind === "secret") {
    const control = (
      <input
        className="k-input"
        id={field.id}
        type="password"
        name={field.name}
        required={field.required}
        placeholder={field.placeholder}
        autoComplete="off"
        data-so-secret=""
        data-1p-ignore=""
        data-lpignore="true"
        data-bwignore=""
        data-form-type="other"
        aria-label={field.label}
      />
    );
    return (
      <KFormRow label={field.label} hint={field.hint ?? undefined} variant={field.layout ?? ""}>
        {control}
      </KFormRow>
    );
  }
  if (field.kind === "status") {
    return field.state === "failing"
      ? <p className="k-notice" role="alert" data-monitoring={field.sink} data-state={field.state}><KIcon name="alert" small /><span>{field.text}</span></p>
      : <p className="k-note" data-monitoring={field.sink} data-state={field.state}>{field.text}</p>;
  }
  if (field.kind === "row") {
    return <KFormRow label={field.label} hint={field.hint ?? undefined} variant={field.layout ?? ""}>{null}</KFormRow>;
  }
  if (field.kind === "disclose") {
    return <KDisclose summary={field.label}>{field.fields.map((one, idx) => <SettingsFieldView key={idx} field={one} />)}</KDisclose>;
  }
  if (field.kind === "segment") {
    return (
      <KFormRow label={field.label} hint={field.hint ?? undefined}>
        <div className="k-seg" role="group" aria-label={field.label}>
          {field.items.map(([value, label]) => <button key={value} type="submit" name={field.name} value={value} aria-pressed={String(field.current === value) as "true" | "false"}>{label}</button>)}
        </div>
      </KFormRow>
    );
  }
  if (field.kind === "color") {
    return (
      <KFormRow label={field.label} hint={field.hint ?? undefined}>
        <input type="color" name={field.name} defaultValue={field.value} aria-label={field.ariaLabel} style={{ width: "40px", height: "36px", padding: "2px", border: "1px solid var(--tr-input-line)", borderRadius: "8px", background: "var(--tr-surface-cell)", cursor: "pointer" }} />
      </KFormRow>
    );
  }
  if (field.kind === "input") {
    return (
      <KFormRow label={field.label} hint={field.hint ?? undefined} variant={field.layout ?? ""}>
        <KInput
          id={field.id}
          name={field.name}
          type={field.type ?? "text"}
          defaultValue={field.value}
          placeholder={field.placeholder}
          required={field.required}
          pattern={field.pattern}
          spellCheck={field.spellCheck}
          autoComplete={field.autoComplete}
          min={field.min}
          max={field.max}
          step={field.step}
          aria-label={field.ariaLabel ?? field.label}
        />
      </KFormRow>
    );
  }
  if (field.kind === "textarea") {
    return <>
      {field.suggestions?.length ? <KActs>{field.suggestions.map((command, index) =>
        <KButton key={command} sm label={index === 0 ? `${command} (best)` : command} onClick={event => {
          const input = event.currentTarget.form?.elements.namedItem(field.name);
          if (!(input instanceof HTMLTextAreaElement)) return;
          input.value = command;
          input.dispatchEvent(new Event("input", { bubbles: true }));
          input.focus();
        }} />
      )}</KActs> : null}
      <KFormRow label={field.label} hint={field.hint ?? undefined} variant={field.layout ?? "wide"}>
        <KTextarea
          id={field.id}
          name={field.name}
          defaultValue={field.value}
          placeholder={field.placeholder}
          rows={field.rows}
          required={field.required}
          className={field.mono ? "k-mono" : undefined}
          aria-label={field.label}
        />
      </KFormRow>
    </>;
  }
  if (field.kind === "select") {
    return (
      <KFormRow label={field.label} hint={field.hint ?? undefined} variant={field.layout ?? ""}>
        <KSelect id={field.id} name={field.name} aria-label={field.label} defaultValue={field.current} items={field.items} />
      </KFormRow>
    );
  }
  if (field.kind === "switch") {
    return (
      <KFormRow label={field.label} hint={field.hint ?? undefined} variant={field.layout ?? "inline"}>
        <KSwitchInput id={field.id} name={field.name} label={field.switchLabel ?? field.label} defaultChecked={field.on} value={field.value} />
      </KFormRow>
    );
  }
  if (field.kind === "radios") {
    return (
      <KFormRow label={field.legend} hint={field.hint ?? undefined} variant={field.layout ?? "wide"}>
        <SettingsRadios name={field.name} legend={field.legend} initial={field.current} items={field.items} />
      </KFormRow>
    );
  }
  // checkboxes
  return (
    <KFormRow label={field.label} hint={field.hint ?? undefined} variant={field.layout ?? "wide"}>
      <div className="k-sopts">
        {field.items.map((item) => (
          <label key={item.value} className="k-sopt">
            <input type="checkbox" name={field.name} value={item.value} defaultChecked={item.checked} />
            <span>
              <b>{item.label}</b>
              {item.sub ? <span className="k-note"> {item.sub}</span> : null}
            </span>
          </label>
        ))}
      </div>
    </KFormRow>
  );
}

/**
 * Reusable settings form preserving kitSectionForm DOM contracts:
 * - <PostForm> CSRF field + hidden inputs
 * - form.k-sform + data-k-sform + data-k-gate + data-k-confirm
 * - <div className="k-sproof" data-k-proof><StepUpField proof={proof} ... /></div>
 * - .k-ssave + button[data-k-save] + .k-ssave-err [role=alert]
 */
function proofRowOf(proof: string): ProofRow | undefined { return PROOF_INVENTORY.find((row) => row.id === proof); }

const cleanWords = (text: string | null | undefined): string => (text ?? "").replace(/\s+/g, " ").trim();
const capSentence = (text: string): string => {
  const t = cleanWords(text);
  return t === "" ? t : `${t.charAt(0).toUpperCase()}${t.slice(1)}${/[.!?]$/.test(t) ? "" : "."}`;
};
const keptWords = (msg: string): string => `${capSentence(msg)} Your edits are still here.`;

function groupedEntries(entries: readonly [string, string][]): Map<string, string[]> {
  const map = new Map<string, string[]>();
  for (const [name, value] of entries) map.set(name, [...(map.get(name) ?? []), value]);
  return map;
}

function snapshotForm(form: HTMLFormElement, skipField: string | null, submitter: HTMLElement | null = null): [string, string][] {
  let data: FormData;
  try { data = submitter ? new FormData(form, submitter) : new FormData(form); } catch { data = new FormData(form); }
  const out: [string, string][] = [];
  data.forEach((value, name) => {
    if (name !== skipField && typeof value === "string") out.push([name, value]);
  });
  return out;
}

function visibleFieldNames(form: HTMLFormElement, skipField: string | null): string[] {
  const names: string[] = [];
  for (const el of formControlsOf(form) as HTMLInputElement[]) {
    if (!el.name || el.type === "hidden" || el.type === "submit" || el.type === "button" || el.name === skipField) continue;
    if (!names.includes(el.name)) names.push(el.name);
  }
  return names;
}

function problemFromHtml(page: string): string | null {
  try {
    const doc = new DOMParser().parseFromString(page, "text/html");
    const found = doc.querySelector(".k-notice[role=alert] span, .problem, .k-notice[role=alert], [role=alert]");
    const text = cleanWords(found?.textContent);
    return text === "" ? null : text.slice(0, 400);
  } catch {
    return null;
  }
}

export function SettingsSectionForm({ form, leadingFields, children }: { form: SettingsFormSpec; leadingFields?: React.ReactNode; children?: React.ReactNode }): React.ReactElement {
  const pagePath = usePagePath();
  const [stepUpValue, setStepUpValue] = useState("");
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState(false);
  const [refusal, setRefusal] = useState<string | null>(form.problem ?? null);
  const [unconfirmed, setUnconfirmed] = useState(() => Boolean(form.id && searchOf(pagePath).get("unconfirmed") === form.id));
  const [jsReady, setJsReady] = useState(false);
  const [popover, setPopover] = useState<{
    kind: "proof" | "discard";
    snapshot: [string, string][];
    submitter: HTMLElement | null;
    trigger: HTMLElement | null;
    others?: string[];
  } | null>(null);

  const formRef = useRef<HTMLFormElement>(null);
  const initRef = useRef<Map<string, string[]> | null>(null);
  const typedFieldsRef = useRef<Set<string>>(new Set());
  const prevControlValuesRef = useRef<Map<string, string>>(new Map());
  const nativeSubmitRef = useRef(false);
  const pendingRef = useRef(false);
  const leavingRef = useRef(false);

  const passwordless = useContext(Passwordless);
  const fastActs = useContext(FastOwnerActsContext);
  const stepUp = useContext(StepUpContext);
  const localStepUp = useContext(LocalStepUpContext);
  const proofRow = form.proof ? proofRowOf(form.proof) : undefined;
  const save = form.save === undefined ? { label: "Save", variant: "primary" as const } : form.save;
  const formId = form.id;
  const skipField = proofRow?.field ?? null;
  const clearRules = clearRulesOf(form.fields);

  useEffect(() => {
    setRefusal(form.problem ?? null);
  }, [form.problem]);

  useEffect(() => {
    setJsReady(true);
    const el = formRef.current;
    if (!el) return;
    initRef.current = groupedEntries(snapshotForm(el, skipField));
    typedFieldsRef.current.clear();
    const prev = new Map<string, string>();
    for (const control of formControlsOf(el)) {
      if ((control instanceof HTMLSelectElement || control instanceof HTMLInputElement || control instanceof HTMLTextAreaElement) && control.name && !prev.has(control.name)) {
        prev.set(control.name, control.value);
      }
    }
    prevControlValuesRef.current = prev;
    if (formId && new URLSearchParams(window.location.search).get("unconfirmed") === formId) { setUnconfirmed(true); }
    const onPageShow = () => { leavingRef.current = false; pendingRef.current = false; setBusy(false); };
    window.addEventListener("pageshow", onPageShow);
    return () => window.removeEventListener("pageshow", onPageShow);
  }, [formId, skipField]);

  useEffect(() => {
    if (!form.gate || !dirty) return;
    const onUnload = (event: BeforeUnloadEvent) => { if (!leavingRef.current) event.preventDefault(); };
    window.addEventListener("beforeunload", onUnload);
    return () => window.removeEventListener("beforeunload", onUnload);
  }, [form.gate, dirty]);

  if (!form.proof || !proofRow) {
    return (
      <HiddenPostForm action={form.action} id={formId} hiddenFields={form.hidden}>
        {leadingFields}
        {form.fields.map((field, idx) => (
          <SettingsFieldView key={idx} field={field} />
        ))}
        {children}
        {form.note ? <KNote>{form.note}</KNote> : null}
        {save || (form.extraButtons && form.extraButtons.length > 0) ? (
          <KActs>
            {save ? (
              <KButton type="submit" {...(save.variant ? { variant: save.variant } : {})} {...(save.sm ? { sm: save.sm } : {})} label={save.label} />
            ) : null}
            {form.extraButtons?.map((btn, idx) => (
              <KButton
                key={idx}
                type="submit"
                formAction={btn.formaction}
                {...(btn.variant ? { variant: btn.variant } : {})}
                {...(btn.sm ? { sm: btn.sm } : {})}
                label={btn.label}
              />
            ))}
          </KActs>
        ) : null}
      </HiddenPostForm>
    );
  }

  const checkChanged = () => {
    const el = formRef.current;
    if (!el || !form.gate || !initRef.current) return;
    const now = groupedEntries(snapshotForm(el, skipField));
    const changed = visibleFieldNames(el, skipField).some((name) => JSON.stringify(initRef.current!.get(name) ?? []) !== JSON.stringify(now.get(name) ?? []));
    setDirty(changed);
  };

  const proofApplies = (snapshot: readonly [string, string][]): boolean => {
    if (!form.proofWhen) return true;
    const [k, v] = form.proofWhen;
    return snapshot.some(([name, value]) => name === k && value === v);
  };

  const needsPasswordPrompt = (): boolean => {
    if (proofRow.field === null || proofRow.proof === "none") return false;
    if (fastActCovers(proofRow, fastActs)) return false;
    if (proofRow.proof === "step-up" && passwordless) return false;
    if (localStepUp !== undefined) return true;
    if (!isTypedOnlyProof(proofRow) && stepUp !== undefined) return !stepUp.fresh;
    return true;
  };

  const unconfirmedHref = (): string => {
    const here = new URL(window.location.href);
    for (const key of ["said", "problem", "unconfirmed"]) here.searchParams.delete(key);
    if (formId) here.searchParams.set("unconfirmed", formId);
    const anchor = formRef.current?.closest("section[id]")?.id;
    return `${here.pathname}${here.search}${anchor ? `#${anchor}` : ""}`;
  };

  const submitNative = (submitter: HTMLElement | null) => {
    const el = formRef.current;
    if (!el) return;
    if (!form.download) leavingRef.current = true;
    nativeSubmitRef.current = true;
    try {
      if (submitter instanceof HTMLButtonElement && submitter.form === el) el.requestSubmit(submitter);
      else el.requestSubmit();
    } finally {
      nativeSubmitRef.current = false;
    }
    if (form.download) { leavingRef.current = false; pendingRef.current = false; setBusy(false); setStepUpValue(""); }
  };

  const postSnapshot = async (snapshot: readonly [string, string][], proof: readonly [string, string][], submitter: HTMLElement | null) => {
    const el = formRef.current;
    if (!el) return;
    setBusy(true);
    const actionAttr = formActionOf(el, submitter);
    const body = new URLSearchParams();
    for (const [name, value] of [...snapshot, ...proof]) body.append(name, value);
    let response: Response;
    try {
      response = await fetch(actionAttr, { method: "POST", body, credentials: "same-origin", redirect: "follow", headers: keyed({ accept: "text/html" }) });
    } catch {
      leavingRef.current = true;
      window.location.assign(formId ? unconfirmedHref() : window.location.href);
      return;
    }
    const landed = new URL(response.url || actionAttr, window.location.href);
    if (landed.origin !== window.location.origin || landed.pathname === "/login") {
      leavingRef.current = true;
      window.location.assign(formId ? unconfirmedHref() : window.location.href);
      return;
    }
    const problem = landed.searchParams.get("problem");
    if (problem) { pendingRef.current = false; setBusy(false); setStepUpValue(""); setRefusal(keptWords(problem)); return; }
    if (!response.redirected && response.status >= 400 && response.status < 500) {
      const words = problemFromHtml(await response.text().catch(() => ""));
      pendingRef.current = false;
      setBusy(false);
      setStepUpValue("");
      setRefusal(keptWords(words ?? `Toolroll refused this (${response.status}). Nothing changed`));
      return;
    }
    if (!response.ok) { leavingRef.current = true; window.location.assign(formId ? unconfirmedHref() : window.location.href); return; }
    const here = landed.pathname === window.location.pathname;
    const anchor = el.closest("section[id]")?.id;
    leavingRef.current = true;
    const target = `${landed.pathname}${landed.search}${here && anchor ? `#${anchor}` : ""}`;
    if (response.redirected && `${landed.pathname}${landed.search}` !== `${window.location.pathname}${window.location.search}`) {
      window.location.assign(target);
    } else {
      if (response.redirected) window.history.replaceState(window.history.state, "", target);
      window.location.reload();
    }
  };

  const send = (snapshot: [string, string][], proof: [string, string][], submitter: HTMLElement | null) => {
    pendingRef.current = true;
    const el = formRef.current;
    if (form.native || form.download) {
      if (!form.download) setBusy(true);
      if (el?.hasAttribute("data-k-prepare")) {
        let answered = false;
        const done = (problem: string | null) => {
          if (answered) return;
          answered = true;
          if (problem === null) submitNative(submitter);
          else { pendingRef.current = false; setBusy(false); setStepUpValue(""); setRefusal(keptWords(problem)); }
        };
        el.dispatchEvent(new CustomEvent("k-prepare", { detail: { done } }));
        return;
      }
      submitNative(submitter);
      return;
    }
    void postSnapshot(snapshot, proof, submitter);
  };

  const saveTrigger = () => formRef.current?.querySelector<HTMLElement>("[data-k-save]") ??
    formRef.current?.querySelector<HTMLElement>('button[role="switch"]') ?? null;

  const go = (snapshot: [string, string][], submitter: HTMLElement | null) => {
    setRefusal(null);
    setUnconfirmed(false);
    if (submitter instanceof HTMLButtonElement && submitter.hasAttribute("formaction")) { send(snapshot, [], submitter); return; }
    if (proofApplies(snapshot) && needsPasswordPrompt()) {
      const trigger = submitter ?? saveTrigger();
      pendingRef.current = true;
      setPopover({ kind: "proof", snapshot, submitter, trigger });
      return;
    }
    send(snapshot, proofRow.field ? [[proofRow.field, ""]] : [], submitter);
  };

  const handleSubmit = (event: React.FormEvent<HTMLFormElement>) => {
    if (nativeSubmitRef.current) return;
    event.preventDefault();
    if (pendingRef.current) return;
    const el = formRef.current;
    if (!el) return;
    const submitter = ((event.nativeEvent as SubmitEvent).submitter as HTMLElement | null) ?? null;
    if (form.gate && !dirty && !(submitter instanceof HTMLButtonElement && submitter.hasAttribute("formaction"))) return;
    const snapshot = snapshotForm(el, skipField, submitter);
    if (!form.download) {
      const others = Array.from(document.querySelectorAll<HTMLFormElement>("form.k-sform[data-k-gate][data-dirty]"))
        .filter((one) => one !== el)
        .map((one) => cleanWords(one.closest("section")?.querySelector("h2, h3")?.childNodes[0]?.textContent) || "another section");
      if (others.length > 0) {
        const unique = [...new Set(others)];
        const trigger = submitter ?? saveTrigger();
        pendingRef.current = true;
        setPopover({ kind: "discard", snapshot, submitter, trigger, others: unique });
        return;
      }
    }
    go(snapshot, submitter);
  };

  const confirmProof = () => {
    if (!popover || popover.kind !== "proof") return;
    const popEl = document.getElementById(`${formId || "k-sform"}-pop`);
    const pwInput = popEl?.querySelector<HTMLInputElement>('input[type="password"]');
    if (pwInput && pwInput.value === "") { pwInput.setCustomValidity("Enter your password."); pwInput.reportValidity(); pwInput.focus(); return; }
    const { snapshot, submitter } = popover;
    setPopover(null);
    send(snapshot, proofRow.field ? [[proofRow.field, stepUpValue]] : [], submitter);
  };

  const saveLabel = save ? save.label : "Save";
  const popId = `${formId || "k-sform"}-pop`;

  return (
    <>
      <HiddenPostForm
        ref={formRef}
        action={form.action}
        id={formId}
        className="k-sform"
        hiddenFields={form.hidden}
        data-k-sform={form.proof}
        data-k-gate={form.gate ? "1" : undefined}
        data-dirty={form.gate && dirty ? "" : undefined}
        data-k-native={form.native ? "1" : undefined}
        data-k-download={form.download ? "1" : undefined}
        data-k-proof-when={form.proofWhen ? `${form.proofWhen[0]}=${form.proofWhen[1]}` : undefined}
        data-k-confirm={form.confirm}
        onInput={(event) => {
          recordTypedField(event.target, typedFieldsRef.current);
          setRefusal(null);
          checkChanged();
        }}
        onChange={(event) => {
          applyClearRules(formRef.current, event.target, clearRules, typedFieldsRef.current, prevControlValuesRef.current);
          setRefusal(null);
          checkChanged();
        }}
        onSubmit={handleSubmit}
      >
        {leadingFields}
        {form.fields.map((field, idx) => (
          <SettingsFieldView key={idx} field={field} />
        ))}
        {children}
        <div className="k-sproof" data-k-proof="">
          <StepUpField proof={form.proof} value={stepUpValue} onChange={setStepUpValue} optional={form.proofWhen !== undefined} askedElsewhere={jsReady} {...(formId ? { id: `${formId}-proof` } : {})} />
        </div>
        {form.note ? <KNote>{form.note}</KNote> : null}
        {(save || form.said || form.extraButtons?.length) ? <div className="k-ssave">
          <span className="k-ssave-said" aria-live="polite">
            {form.said ?? ""}
          </span>
          {save ? (
            <KButton
              type="submit"
              {...(save.variant ? { variant: save.variant } : {})}
              {...(save.sm ? { sm: save.sm } : {})}
              busy={busy ? "Saving…" : false}
              data-k-save=""
              label={save.label}
            />
          ) : null}
          {form.extraButtons?.map((btn, idx) => (
            <KButton
              key={idx}
              type="submit"
              formAction={btn.formaction}
              {...(btn.variant ? { variant: btn.variant } : {})}
              {...(btn.sm ? { sm: btn.sm } : {})}
              label={btn.label}
            />
          ))}
        </div> : null}
        <div className="k-ssave-err" id={formId ? `${formId}-err` : undefined}>
          {refusal ? (
            <p className="k-notice" role="alert">
              <span>{refusal}</span>
            </p>
          ) : unconfirmed ? (
            <p className="k-notice info" role="status">
              Couldn’t confirm whether this saved. This page shows what is stored now; check it before saving again.
            </p>
          ) : null}
        </div>
      </HiddenPostForm>
      {popover?.kind === "discard" ? (
        <KOverlay
          id={`${formId || "k-sform"}-discard`}
          kind="popover"
          title="Unsaved changes"
          trigger={popover.trigger}
          onClose={() => {
            pendingRef.current = false;
            setPopover(null);
          }}
        >
          <p>
            You have unsaved changes in{" "}
            {popover.others && popover.others.length > 1 ? `${popover.others.slice(0, -1).join(", ")} and ${popover.others.at(-1)}` : popover.others?.[0]}.
            Saving this will discard them.
          </p>
          <KActs>
            <KButton
              variant="primary"
              data-k-discard=""
              label="Save this anyway"
              onClick={() => {
                const { snapshot, submitter } = popover;
                pendingRef.current = false;
                setPopover(null);
                go(snapshot, submitter);
              }}
            />
            <KButton variant="ghost" data-k-close="" label="Cancel" />
          </KActs>
        </KOverlay>
      ) : null}
      {popover?.kind === "proof" ? (
        <KOverlay
          id={popId}
          kind="popover"
          title="Confirm with your password"
          trigger={popover.trigger}
          onClose={() => {
            pendingRef.current = false;
            setStepUpValue("");
            setPopover(null);
          }}
        >
          <p className="k-pop-terms">{cleanWords(form.confirm) || proofRow.action}</p>
          <div
            className="k-sproof"
            onKeyDown={(e) => {
              if (e.key === "Enter") { e.preventDefault(); confirmProof(); }
            }}
          >
            <StepUpField proof={form.proof} value={stepUpValue} onChange={setStepUpValue} autoFocus id={`${formId || "k-sform"}-pop-proof`} />
          </div>
          <KActs>
            <KButton variant="primary" data-k-sconfirm="" label={saveLabel} onClick={confirmProof} />
            <KButton variant="ghost" data-k-close="" label="Cancel" />
          </KActs>
        </KOverlay>
      ) : null}
    </>
  );
}

/** Render declarative SettingsBlockItem list. */
function SettingsBlockItemsView({ items }: { items: readonly SettingsBlockItem[] }): React.ReactElement {
  return (
    <>
      {items.map((item, idx) => {
        if (item.type === "note") {
          return (
            <KNote key={idx}>
              {item.text}
              {item.code ? (
                <>
                  {" "}
                  <KCode>{item.code}</KCode>
                </>
              ) : null}
              {item.suffix ? ` ${item.suffix}` : null}
            </KNote>
          );
        }
        if (item.type === "notice") return <KNotice key={idx}>{item.text}</KNotice>;
        if (item.type === "info") return <KInfoLine key={idx}>{item.text}</KInfoLine>;
        if (item.type === "paragraph") {
          return (
            <p key={idx} className={item.mono ? "k-mono" : undefined}>
              {item.parts ? item.parts.map((part, pIdx) => (part.bold ? <strong key={pIdx}>{part.text}</strong> : part.text)) : item.text}
            </p>
          );
        }
        if (item.type === "links") {
          return (
            <div key={idx} className="k-slinks">
              {item.links.map((link) => (
                <a key={link.href} className="k-slink" href={link.href}>
                  <span className="k-slink-body">
                    <span className="k-slink-t">{link.label}</span>
                    {link.sub ? <span className="k-slink-s">{link.sub}</span> : null}
                  </span>
                  <span className="k-slink-arr">›</span>
                </a>
              ))}
            </div>
          );
        }
        if (item.type === "facts") {
          return <KFacts key={idx} rows={item.rows.map((row) => [row.label, row.mono ? <KCode>{row.value}</KCode> : row.value] as const)} />;
        }
        if (item.type === "records") {
          if (item.records.length === 0) { return item.emptyText ? <KNote key={idx}>{item.emptyText}</KNote> : null; }
          return (
            <div key={idx} className="k-srecs">
              {item.records.map((rec, rIdx) => (
                <KSettingsRecord
                  key={rIdx}
                  {...(rec.backupState ? { "data-backup-state": rec.backupState } : {})}
                  title={
                    <>
                      {rec.badgeTone === "needs" ? <RowStatusGlyph tone="needs" /> : null}
                      {rec.mono ? <span className="k-mono">{rec.title}</span> : rec.title}{" "}
                      {rec.badge ? <KChip word={rec.badge} tone={rec.badgeTone === "ok" ? "done" : rec.badgeTone === "bad" ? "failed" : ""} /> : null}
                    </>
                  }
                  sub={rec.sub}
                  when={rec.when}
                  action={
                    <>
                      {rec.links?.map((link) => (
                        <KLinkButton
                          key={link.href}
                          href={link.href}
                          variant={link.variant === "danger" ? "tinted" : (link.variant ?? "tinted")}
                          sm
                          label={link.label}
                        />
                      ))}
                      {rec.form ? <SettingsSectionForm form={rec.form} /> : null}
                    </>
                  }
                />
              ))}
            </div>
          );
        }
        if (item.type === "form") { return <SettingsSectionForm key={idx} form={item.form} />; }
        if (item.type === "disclose") {
          return (
            <KDisclose key={idx} summary={item.label} {...(item.open !== undefined ? { open: item.open } : {})}>
              <SettingsBlockItemsView items={item.items} />
            </KDisclose>
          );
        }
        if (item.type === "actions") {
          return (
            <KActs key={idx}>
              {item.actions.map((act, aIdx) =>
                act.href ? (
                  <KLinkButton
                    key={aIdx}
                    href={act.href}
                    variant={act.variant === "danger" ? "tinted" : (act.variant ?? "tinted")}
                    {...(act.sm !== undefined ? { sm: act.sm } : {})}
                    label={act.label}
                  />
                ) : act.form ? (
                  <SettingsSectionForm key={aIdx} form={act.form} />
                ) : null,
              )}
            </KActs>
          );
        }
        if (item.type === "bullets") {
          return (
            <div key={idx}>
              {item.title ? (
                <p className="k-note">
                  <strong>{item.title}</strong>
                </p>
              ) : null}
              <ul>
                {item.items.map((line, lIdx) => (
                  <li key={lIdx}>{line}</li>
                ))}
              </ul>
            </div>
          );
        }
        if (item.type === "code-line") {
          return <KFormRow key={idx} label={item.label} hint={item.hint} variant="wide"><code className="k-scode">{item.code}</code></KFormRow>;
        }
        return (
          <div key={idx}>
            {item.title ? <p className="k-note">{item.title}</p> : null}
            <pre className="k-mono">{item.code}</pre>
          </div>
        );
      })}
    </>
  );
}

/** Render a declarative section block. */
export function SettingsSectionBlockView({ section, asked = false, children }: { section: SettingsSectionBlock; asked?: boolean; children?: React.ReactNode }): React.ReactElement {
  return (
    <KSettingsSection id={section.id} title={section.title} state={section.state} lead={section.lead} tabIndex={asked ? -1 : undefined}
      right={section.right === undefined ? undefined : <span id={section.right.id}><SettingsBlockItemsView items={section.right.items} /></span>}>
      {children}
      <SettingsBlockItemsView items={section.items} />
    </KSettingsSection>
  );
}

type ClearRule = {
  targetName: string;
  field: string;
  from: readonly string[];
  to: readonly string[];
};

/** Appended at the end so reviewed function ordinals above (password-freshness.test.ts) stay stable. */
function formControlsOf(form: HTMLFormElement): Element[] {
  const controls = Object.getOwnPropertyDescriptor(HTMLFormElement.prototype, "elements")?.get?.call(form) as HTMLFormControlsCollection | undefined;
  return Array.from(controls ?? []);
}

function clearRulesOf(fields: readonly SettingsFieldSpec[]): ClearRule[] {
  const out: ClearRule[] = [];
  for (const field of fields) {
    if (field.kind === "input" && field.clearOn) {
      out.push({ targetName: field.name, field: field.clearOn.field, from: field.clearOn.from, to: field.clearOn.to });
    } else if (field.kind === "disclose") {
      out.push(...clearRulesOf(field.fields));
    }
  }
  return out;
}

function recordTypedField(target: EventTarget | null, typedFields: Set<string>): void {
  if ((target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) && target.name) {
    typedFields.add(target.name);
  }
}

function applyClearRules(
  form: HTMLFormElement | null,
  target: EventTarget | null,
  clearRules: readonly ClearRule[],
  typedFields: Set<string>,
  prevValues: Map<string, string>,
): void {
  if (!(target instanceof HTMLSelectElement || target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) || !target.name) return;
  recordTypedField(target, typedFields);
  const prev = prevValues.get(target.name);
  const next = target.value;
  prevValues.set(target.name, next);
  if (!form || prev === undefined || clearRules.length === 0) return;
  for (const rule of clearRules) {
    if (rule.field !== target.name) continue;
    if (!rule.from.includes(prev) || !rule.to.includes(next)) continue;
    if (typedFields.has(rule.targetName)) continue;
    for (const control of formControlsOf(form)) {
      if (control instanceof HTMLInputElement && control.name === rule.targetName) {
        control.value = "";
      }
    }
  }
}
