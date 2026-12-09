/**
 * The Spend page (docs/plans/spend-dashboard.md, slice 1), in the kit's Settings frame (group "spend"): the monthly
 * limits first (the one that needs you on top), then what agent work cost in a month, with API dollars, plan usage
 * and unknown cost kept apart and never added together, broken down by project and model (and, on demand, role,
 * person and the costliest runs), the plan windows, suggestions and rules, and what isn't recorded here. An instance
 * operator's page. A limit changes in place: Edit limit opens its form under the row (`?edit=<target>`), saved with a
 * step-up. The page's own layout is in workspace.css (`.spend…`).
 */
import React, { useState } from "react";
import { approvalAsk, termsOf } from "../../design/kit.js";
import { limitNeedsYou, money } from "../../settings-shared.js";
import type { LimitEdit, LimitRowView } from "../../settings-data.js";
import type { SpendLine, SpendRole } from "../../spend-report.js";
import type { SavingsSide } from "../../route-savings.js";
import { KActs, KButton, KChip, KDisclose, KDock, KEmpty, KField, KInput, KLinkButton, KLinkSeg, KNeedsPanel, KNote, KNotice, KSettingsShell } from "../ui/kit/index.js";
import { PostForm } from "../ui/index.js";
import type { SpendSavingsRow, SpendViewData } from "./settings-types.js";

const SAVINGS_LABEL = "observed, not a promise";

const ROLE_WORDS: Record<SpendRole, string> = {
  builder: "Builds", repair: "Repairs", planner: "Plans", reviewer: "Reviews", scout: "Scouting",
  lead: "Lead chat", chat: "Chat", subagent: "Subagents", flow: "Flows", evals: "Evals",
};

/** What this page doesn't record, in plain words (docs/plans/spend-dashboard.md §2.2). */
const NOT_COUNTED: readonly string[] = [
  "Sizing a new task (Claude or OpenRouter)",
  "Memory checks that read finished chat sessions",
  "Coding sessions in Code",
  "A flow draft that failed",
  "A Sort step that failed before saving its answer",
];

const projectName = (repo: string) => repo.split("/").filter(Boolean).pop() ?? repo;
const usd = (microusd: number): string => `$${(microusd / 1_000_000).toFixed(microusd !== 0 && Math.abs(microusd) < 10_000_000 ? 2 : 0)}`;
const each = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const monthWords = (name: string, style: "long" | "short" = "long"): string =>
  new Intl.DateTimeFormat("en-US", { month: style, year: "numeric", timeZone: "UTC" }).format(new Date(`${name}-01T00:00:00.000Z`));

/** A line's plan usage in words: the reported usage, or that none was reported. Never $0 for unreported usage. */
const usageWords = (line: SpendLine): string =>
  line.usageCount === 0 ? "—" : line.usageMicrousd > 0 ? `${money(line.usageMicrousd)}${line.usageUnreported > 0 ? ` + ${line.usageUnreported} not reported` : ""}` : "not reported";
/** A line's unknown cost in words: how many, and a saved charge as an estimate. Never $0. */
const unknownWords = (line: SpendLine): string => {
  const counted = line.estimatedMicrousd > 0 ? `${money(line.estimatedMicrousd)} estimated` : "";
  return line.unknown > 0 ? `${line.unknown}${counted === "" ? "" : ` · ${counted}`}` : counted === "" ? "—" : counted;
};
const apiWords = (line: SpendLine): string => line.apiMicrousd > 0 ? money(line.apiMicrousd) : "—";

function Sec({ id, title, state = "", children, ...attrs }: { id: string; title: string; state?: string; children: React.ReactNode } & Record<`data-${string}`, string>) {
  return <section className="k-sec spend-sec" aria-labelledby={`spend-${id}`} {...attrs}>
    <div className="k-secthead"><h3 id={`spend-${id}`}>{title}{state ? <> <small>· {state}</small></> : null}</h3></div>
    {children}
  </section>;
}

/** A breakdown as quiet bars of API dollars; plan usage and unknown cost stay on the line, never added in. */
function Bars({ head, lines, name, max, top = 12, detail = () => "" }: { head: string; lines: readonly SpendLine[]; name: (key: string) => string; max: number; top?: number; detail?: (line: SpendLine) => string }) {
  // Floor the visual bar scale at $1 so a sub-cent charge (<$0.01) reads as a tiny sliver instead of a full-width bar.
  const scale = Math.max(max, 1_000_000);
  const total = lines.reduce((sum, line) => sum + line.apiMicrousd, 0);
  return <div className="spend-bars" role="table" aria-label={head}>
    <div className="spend-bar h" role="row"><span role="columnheader">{head}</span><span role="columnheader" /><span className="spend-bar-v" role="columnheader">API dollars</span></div>
    {lines.slice(0, top).map(line => {
      const sub = [detail(line), line.usageCount > 0 ? `plan usage ${usageWords(line)}` : "", line.unknown > 0 || line.estimatedMicrousd > 0 ? `unknown ${unknownWords(line)}` : ""].filter(Boolean).join(" · ");
      const width = line.apiMicrousd > 0 ? Math.max(0, Math.min(100, (line.apiMicrousd / scale) * 100)) : 0;
      return <div key={line.key} className="spend-bar" role="row">
        <span className="spend-bar-n" role="cell">{name(line.key)}{sub === "" ? null : <small data-amount-kind={line.usageCount > 0 ? "subscription" : "unknown"}>{sub}</small>}</span>
        <span className="spend-lane" role="cell" aria-hidden="true">{line.apiMicrousd > 0 ? <i style={{ width: `${width.toFixed(1)}%` }} title={apiWords(line)} /> : null}</span>
        <span className="spend-bar-v" role="cell" data-amount-kind="api">{apiWords(line)}</span>
      </div>;
    })}
    <div className="spend-bar tot" role="row"><span role="cell">Total</span><span role="cell" /><span className="spend-bar-v" role="cell">{total > 0 ? money(total) : "—"}</span></div>
  </div>;
}

const editHref = (target: string, month: string, current: string): string =>
  `/spend?${month === current ? "" : `month=${month}&`}edit=${encodeURIComponent(target)}`;
const formIdOf = (target: string) => `limit-${target.replace(/[^a-z0-9]+/gi, "-").replace(/^-|-$/g, "").slice(0, 60) || "new"}`;
const USD_SHAPE = /^\d+$/;

/** The open limit form, under its row: amount and pause, checked next to the field before any password (the server
 * checks it again); saving is a step-up (/spend/budget proves the password again, in the write). Remove skips it. */
function LimitForm({ row, edit, view, targets }: { row: LimitRowView | null; edit: LimitEdit; view: SpendViewData; targets: SpendViewData["targets"] }) {
  const id = formIdOf(edit.target);
  const facts = view.facts ?? { passwordless: false, remembered: false };
  const amount = edit.usd ?? (row?.budget ? String(Math.round(row.budget.limitMicrousd / 1_000_000)) : "");
  const stop = edit.stop ?? row?.budget?.hardStop ?? true;
  const [fieldError, setFieldError] = useState<string | null>(edit.fieldError ?? null);
  const back = view.month === view.current ? "/spend" : `/spend?month=${view.month}`;
  const check = (event: React.FormEvent<HTMLFormElement>) => {
    const submitter = (event.nativeEvent as SubmitEvent).submitter;
    if (submitter?.hasAttribute("data-spend-remove")) return;
    const input = event.currentTarget.querySelector<HTMLInputElement>("[data-spend-usd]");
    if (input === null) return;
    const value = input.value.replace(/[$,\s]/g, "");
    if (USD_SHAPE.test(value) && +value >= 1 && +value <= 10_000_000) { setFieldError(null); input.value = value; return; }
    event.preventDefault();
    setFieldError("Use a whole number of dollars, at least $1, like 40. Nothing changed.");
    input.focus();
  };
  return <PostForm action="/spend/budget" className="spend-edit" id={id} data-spend-limit="" noValidate onSubmit={check}>
    {row !== null ? <input type="hidden" name="target" value={row.target} /> : null}
    {row === null && targets !== undefined ? <KField label="For">{({ id: forId }) => <span className="k-selw wide"><select className="k-sel" id={forId} name="target" required defaultValue={edit.target}>
      {(["People", "Subagents"] as const).map(group => {
        const members = targets.filter(one => one.group === group);
        return members.length === 0 ? null : <optgroup key={group} label={group}>{members.map(one => <option key={one.value} value={one.value}>{one.label}</option>)}</optgroup>;
      })}
    </select></span>}</KField> : null}
    <div className="spend-edit-row">
      <KField label="Monthly limit (US dollars)" error={fieldError}>{({ id: usdId, describedBy, invalid }) =>
        <KInput id={usdId} name="usd" defaultValue={amount} inputMode="numeric" autoComplete="off" data-spend-usd="" autoFocus aria-invalid={invalid || undefined} aria-describedby={describedBy || undefined} />}</KField>
      <div className="k-checks"><label><input type="checkbox" name="stop" value="1" defaultChecked={stop} />Pause new API work at the limit</label></div>
    </div>
    <KNote>{`Unchecked means alerts only. Plan usage never counts toward a limit. ${termsOf("step-up", facts)}`}</KNote>
    {approvalAsk("step-up", facts) === "password"
      ? <KField label="Your password">{({ id: pwId }) => <KInput id={pwId} name="password" type="password" autoComplete="current-password" required />}</KField>
      : null}
    <KActs>
      <KButton variant="primary" type="submit" docked name="action" value="save" label="Save limit" />
      {row?.budget ? <KButton variant="ghost" type="submit" name="action" value="remove" formNoValidate data-spend-remove="" label="Remove limit" /> : null}
      <KLinkButton variant="ghost" href={back} label="Cancel" />
    </KActs>
    {edit.problem ? <KNotice>{edit.problem}</KNotice> : null}
  </PostForm>;
}

function LimitRow({ row, view, current, open }: { row: LimitRowView; view: SpendViewData; current: string; open: LimitEdit | null }) {
  const budget = row.budget;
  const hot = budget !== null && limitNeedsYou(budget);
  const over = budget !== null && budget.spentMicrousd >= budget.limitMicrousd;
  const hint = budget === null ? "No limit." : over && budget.hardStop ? "Used up: new API work waits until next month or a higher limit."
    : `${budget.hardStop ? "Pauses new API work at the limit." : "Alerts only."}${budget.unpriced > 0 ? ` ${each(budget.unpriced, "piece")} of work without a price.` : ""}`;
  const fig = budget === null ? `${money(row.spentMicrousd)} so far` : `${money(budget.spentMicrousd)} of ${usd(budget.limitMicrousd)} · ${budget.percent}%`;
  return <div className="spend-lim" {...(budget === null ? {} : { "data-budget": String(budget.id) })}>
    <div className="spend-lim-h">
      <span className="spend-lim-l"><span className="spend-lim-t">{row.label}{hot ? <KChip word="Needs you" tone="needs" /> : null}</span><span className="spend-lim-x">{hint}</span></span>
      <span className="spend-fig">{fig}</span>
      <span className="spend-lim-a">{open !== null ? null : <KLinkButton sm href={editHref(row.target, view.month, current)} label={budget === null ? "Set a limit" : "Edit limit"} />}</span>
    </div>
    {budget === null ? null : <span className={`spend-meter${over ? " over" : ""}`} role="meter" aria-valuemin={0} aria-valuemax={budget.limitMicrousd} aria-valuenow={budget.spentMicrousd} aria-label={`${row.label}: ${fig}`}>
      <i style={{ width: `${Math.min(100, Math.max(0, budget.percent))}%` }} />
    </span>}
    {open === null ? null : <LimitForm row={row} edit={open} view={view} targets={undefined} />}
  </div>;
}

const sizeWords = (size: "small" | "medium") => size === "small" ? "Small tasks" : "Routine tasks";
const dateWords = (iso: string) => new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" }).format(new Date(iso));
const STATUS_TONE: Record<string, "" | "live" | "needs"> = { active: "live", trialling: "live", paused: "needs" };
const cap = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

/** One side of a rule's comparison: its model and window, the median API dollars a task (— when hidden), and the
 * completeness, plan usage, unknown cost and remediation counts, each on its own line. */
function SavingsSideView({ label, side, words }: { label: string; side: SavingsSide; words: { median: string; parts: string[] } }) {
  return <div className="spend-rr-s" role="group" aria-label={`${label}: ${side.name}`} data-side={label.toLowerCase()}>
    <span className="spend-rr-k">{label} · {side.name} · {dateWords(side.from)} to {dateWords(side.to)}</span>
    <span className="spend-rr-v" data-amount-kind="api" data-microusd={side.medianApiMicrousd ?? ""}>{words.median} <small>median API dollars a task</small></span>
    <ul className="spend-rr-p">
      <li data-priced={side.apiPriced} data-results={side.results}>{words.parts[0]!}</li>
      <li data-amount-kind="subscription">{cap(words.parts[1]!)}</li>
      <li data-amount-kind="unknown">{cap(words.parts[2]!)}</li>
      <li>{cap(words.parts[3]!)}</li>
    </ul>
  </div>;
}

function SavingsRowView({ row }: { row: SpendSavingsRow }) {
  const suggestion = row.kind === "suggestion";
  const what = `${row.cheaper.name} instead of ${row.configured.name}${row.kind === "trial" ? " (a trial)" : suggestion ? " (suggested, not in use)" : ""}`;
  const href = `/settings/models?scope=${encodeURIComponent(row.repo)}#models-suggested`;
  return <article className="spend-rr" data-savings-row="" data-kind={row.kind} data-state={row.state} data-enough={row.enough ? "yes" : "no"}>
    <div className="spend-rr-h"><span className="spend-rr-t">{row.project} · {sizeWords(row.size)}</span><KChip word={row.status} tone={STATUS_TONE[row.state] ?? ""} /></div>
    <span className="spend-rr-x">{what}</span>
    <div className="spend-rr-g">
      <SavingsSideView label={suggestion ? "Configured" : "Before"} side={row.configured} words={row.sides.configured} />
      <SavingsSideView label={suggestion ? "Suggested" : "After"} side={row.cheaper} words={row.sides.cheaper} />
    </div>
    {row.enough ? null : <p className="k-note" data-not-enough="">{row.notEnough}</p>}
    <p className="k-note" data-prices="">{row.pricesLine}</p>
    <span><a className="k-link" href={href}>{suggestion ? "Review in Models settings" : "Open Models settings"}</a></span>
  </article>;
}

/** Suggestions and rules (docs/plans/results-routing.md, slice 4): per project and size, each live or recently ended
 * rule or trial, and each standing suggestion, with what it observed over matched 90-day windows. Labelled "observed,
 * not a promise"; a median shows only from 5 API-priced results a side; unknown is "—", never $0. Read-only. */
function SavingsSection({ savings }: { savings: NonNullable<SpendViewData["savings"]> }) {
  const state = `${SAVINGS_LABEL} · 90 days a side`;
  if ("error" in savings) return <Sec id="savings" title="Suggestions and rules" state={state} data-savings="error"><KNotice>Suggestions and rules can't be read right now. Nothing else on this page is affected.</KNotice></Sec>;
  if (savings.rows.length === 0) {
    return <Sec id="savings" title="Suggestions and rules" state={state} data-savings="empty">
      <KEmpty title="No suggestions or rules yet." text="When a cheaper model does as well on a project's small or routine tasks, its suggestion shows here, and once it's in use, what it cost before and after." />
    </Sec>;
  }
  return <Sec id="savings" title="Suggestions and rules" state={state} data-savings="rows">
    <p className="k-note">Median API dollars a task, including revision and repair runs. Plan usage and unknown cost are counted apart, never added in. A median shows once each side has {savings.minPriced} results priced in API dollars.</p>
    {savings.staleSince === null ? null : <p className="k-note" data-savings-stale="">Some results were last checked on {dateWords(savings.staleSince)}; they update while Toolroll runs.</p>}
    {savings.rows.map(row => <SavingsRowView key={`${row.kind}-${row.id}`} row={row} />)}
  </Sec>;
}

/** Chat charges to accept: a Direct Chat on a paid key that ended before its cost was seen holds that key until a person
 * accepts the charge (it counts at what it reserved). Each accepts on its own, with a step-up (/spend/chat-charge). */
function ChatChargesSection({ view }: { view: SpendViewData }) {
  const charges = view.chatCharges ?? [];
  const facts = view.facts ?? { passwordless: false, remembered: false };
  const ask = approvalAsk("step-up", facts) === "password";
  return <Sec id="chat-charges" title="Chat charges to accept" state={each(charges.length, "charge")} data-chat-charges="">
    <p className="k-note">These chats ended before Toolroll could see what they cost, so chats on that key wait until you accept the charge. Each counts at what it set aside.</p>
    {charges.map(one => <PostForm key={one.turn} action="/spend/chat-charge" className="spend-lim" data-chat-charge={one.turn}>
      <input type="hidden" name="turn" value={one.turn} />
      <div className="spend-lim-h">
        <span className="spend-lim-l"><span className="spend-lim-t">{one.source}<KChip word="Needs you" tone="needs" /></span><span className="spend-lim-x">{`${one.person}’s chat · ended ${dateWords(one.endedAt)}`}</span></span>
        <span className="spend-fig">{one.amount}</span>
        <span className="spend-lim-a"><KButton sm type="submit" label="Accept charge" /></span>
      </div>
      {ask ? <KField label="Your password">{({ id }) => <KInput id={id} name="password" type="password" autoComplete="current-password" required />}</KField> : null}
    </PostForm>)}
  </Sec>;
}

/** 7-day Lead prompt-cache hit rate per path/provider/model and cold later steps (from `lead_step`). */
function LeadCacheSection({ cache }: { cache: NonNullable<SpendViewData["leadCache"]> }) {
  const pct = (rate: number | null) => rate === null ? "—" : `${Math.round(rate * 100)}%`;
  const hitState = cache.totalSteps === 0
    ? `last ${cache.days} days`
    : `last ${cache.days} days · ${cache.hitRate === null ? "unreported" : `${pct(cache.hitRate)} hit`} · ${cache.coldLaterSteps}/${cache.laterSteps} cold later steps`;
  return <Sec id="lead-cache" title="Lead prompt cache" state={hitState} data-lead-cache="">
    {cache.rows.length === 0 ? <p className="k-note">No Lead requests recorded in the last {cache.days} days.</p> : <div className="spend-bars" role="table" aria-label="Lead prompt cache">
      <div className="spend-bar h" role="row"><span role="columnheader">Path · provider · model</span><span role="columnheader" /><span className="spend-bar-v" role="columnheader">Hit rate</span></div>
      {cache.rows.map(row => {
        const cold = row.laterSteps === 0
          ? "no later steps"
          : row.laterReportedSteps === 0
            ? "later steps unreported"
            : `${row.coldLaterSteps}/${row.laterReportedSteps} cold later steps`;
        const sub = `${cold} · ${each(row.steps, "step")}`;
        const width = row.hitRate === null ? 0 : Math.max(0, Math.min(100, row.hitRate * 100));
        return <div key={`${row.path}-${row.provider}-${row.model}`} className="spend-bar" role="row">
          <span className="spend-bar-n" role="cell">{`${row.path} · ${row.provider} · ${row.model}`}<small>{sub}</small></span>
          <span className="spend-lane" role="cell" aria-hidden="true">{row.hitRate === null ? null : <i style={{ width: `${width.toFixed(1)}%` }} title={pct(row.hitRate)} />}</span>
          <span className="spend-bar-v" role="cell">{pct(row.hitRate)}</span>
        </div>;
      })}
    </div>}
  </Sec>;
}

export function SpendView({ view, said, problem }: { view: SpendViewData; said: string | null; problem: string | null }): React.ReactElement {
  const current = view.current ?? view.month;
  const edit = view.edit ?? null;
  const rows = view.limitRows;
  const openFor = (row: LimitRowView) => edit !== null && edit.target === row.target ? edit : null;
  const targets = view.targets ?? [];
  const adding = edit !== null && !rows.some(row => row.target === edit.target) && targets.length > 0 ? edit : null;
  const { totals } = view.report;
  const usageValue = totals.usageCount === 0 ? "None" : totals.usageMicrousd > 0 ? money(totals.usageMicrousd) : "Not reported";
  const usageMeta = totals.usageCount === 0 ? "No plan usage recorded"
    : totals.usageMicrousd > 0 ? `of usage at API prices${totals.usageUnreported > 0 ? ` · ${each(totals.usageUnreported, "piece")} of work not reported` : ""}` : `${each(totals.usageCount, "piece")} of work`;
  const unknownValue = totals.unknown === 0 ? "None" : String(totals.unknown);
  const unknownMeta = [totals.unknown > 0 ? `${totals.unknown === 1 ? "piece" : "pieces"} of work with billing not proved or cost not recorded` : "Nothing with an unknown cost",
    ...(totals.estimatedMicrousd > 0 ? [`counted as ${money(totals.estimatedMicrousd)} (estimated)`] : [])].join(" · ");
  const label = monthWords(view.month, "long");
  const monthItems = [{ key: view.previous, label: monthWords(view.previous, "short"), href: `/spend?month=${view.previous}` }, { key: view.month, label: monthWords(view.month, "short"), href: `/spend?month=${view.month}` },
    ...(view.next === null ? [] : [{ key: view.next, label: monthWords(view.next, "short"), href: `/spend?month=${view.next}` }])];
  const nothing = view.report.byProject.length === 0 && view.report.byModel.length === 0 && totals.unknown === 0 && totals.usageCount === 0;
  const max = Math.max(0, ...view.report.byProject.map(line => line.apiMicrousd), ...view.report.byModel.map(line => line.apiMicrousd));
  const runs = view.report.topRuns;
  const cacheAlerts = view.leadCache?.alerts ?? [];
  const docked = edit !== null && (rows.some(row => row.target === edit.target) || adding !== null);
  return <KSettingsShell group="spend" title="Spend" lead="What agents cost, by project and by model, with the limits that stop them. Dates are UTC months."
    flags={{ spend: rows.some(one => one.budget !== null && limitNeedsYou(one.budget)) || cacheAlerts.length > 0 }}>
    <div className="spend">
      <KNeedsPanel
        items={cacheAlerts.map(alert => ({
          title: `Lead prompt cache dropped on ${alert.path}`,
          text: `${Math.round(alert.dailyHitRate * 100)}% hit rate today (${alert.day}), down ${alert.dropPoints.toFixed(1)} points from its first-week baseline of ${Math.round(alert.baselineHitRate * 100)}%.`,
          action: <KLinkButton sm href="#spend-lead-cache" label="Review cache" />,
        }))}
      />
      {(view.chatCharges ?? []).length === 0 ? null : <ChatChargesSection view={view} />}
      {view.budgets === null ? null : <Sec id="limits" title="Monthly limits" state={monthWords(current, "long").split(" ")[0]!}>
        {problem ? <KNotice>{problem}</KNotice> : said ? <p className="k-note" role="status">{said}</p> : null}
        {rows.map(row => <LimitRow key={row.target} row={row} view={view} current={current} open={openFor(row)} />)}
        {targets.length === 0 ? null : <div className="spend-lim">
          <div className="spend-lim-h">
            <span className="spend-lim-l"><span className="spend-lim-t">A person or a subagent</span><span className="spend-lim-x">A limit for one person’s or one subagent’s work.</span></span>
            <span />
            <span className="spend-lim-a">{adding === null ? <KLinkButton sm href={editHref("new", view.month, current)} label="Add a limit" /> : null}</span>
          </div>
          {adding === null ? null : <LimitForm row={null} edit={adding} view={view} targets={targets} />}
        </div>}
      </Sec>}
      <div className="spend-month">
        <KLinkSeg label="Month" current={view.month} items={monthItems} />
        <KLinkButton variant="ghost" sm href={`/spend?month=${view.month}&format=csv`} download="" label="Download CSV" />
      </div>
      <section className="spend-sum" aria-label={label}>
        <div data-amount-kind="api" data-microusd={totals.apiMicrousd}><span className="spend-sum-k">API dollars · {label}{view.month === current ? " so far" : ""}</span><span className="spend-sum-v">{money(totals.apiMicrousd)}</span><span className="spend-sum-x">Recorded charges to API keys</span></div>
        <div data-amount-kind="subscription" data-microusd={totals.usageMicrousd} data-unreported={totals.usageUnreported}><span className="spend-sum-k">Plan usage</span><span className="spend-sum-v">{usageValue}</span><span className="spend-sum-x">{usageMeta}</span></div>
        <div data-amount-kind="unknown" data-count={totals.unknown} data-estimated-microusd={totals.estimatedMicrousd}><span className="spend-sum-k">Unknown</span><span className="spend-sum-v">{unknownValue}</span><span className="spend-sum-x">{unknownMeta}</span></div>
      </section>
      {nothing ? <KEmpty title={`Nothing spent in ${label}.`} /> : <>
        {view.report.byProject.length === 0 ? null : <Sec id="by-project" title="By project"><Bars head="Project" lines={view.report.byProject} name={projectName} max={max} /></Sec>}
        {view.report.byModel.length === 0 ? null : <Sec id="by-model" title="By model"><Bars head="Model" lines={view.report.byModel} name={key => key} max={max} detail={line => line.chosen.length === 0 ? "" : `chosen as ${line.chosen.join(", ")}`} /></Sec>}
        {view.report.byRole.length === 0 && view.report.byPerson.length === 0 && runs.length === 0 ? null : <KDisclose summary="By role, by person and the costliest runs">
          {view.report.byRole.length === 0 ? null : <Bars head="Role" lines={view.report.byRole} name={key => ROLE_WORDS[key as SpendRole] ?? key} max={max} />}
          {view.report.byPerson.length === 0 ? null : <Bars head="Person" lines={view.report.byPerson} name={key => key} max={max} />}
          {runs.length === 0 ? null : <div className="spend-runs">{runs.map(run => <div key={run.runId} className="spend-run" data-run={run.runId}>
            <span><a className="k-link" href={`/t/${encodeURIComponent(run.taskId)}`}>{run.taskId}</a> · <a className="k-link" href={`/r/${run.runId}`}>{ROLE_WORDS[run.role]} {run.runId}</a></span>
            <span className="k-num">{money(run.microusd)}</span>
            <small>{run.project === null ? "" : `${projectName(run.project)} · `}<span className="k-mono">{run.provider} · {run.model}</span></small>
          </div>)}</div>}
        </KDisclose>}
      </>}
      {view.windows === null || view.windows.tiles.length === 0 ? null : <Sec id="windows" title="Plan windows"><div className="spend-wins">{view.windows.tiles.map(tile =>
        <div key={tile.key} className={`spend-win ${tile.tone}`} data-limit={tile.key} {...(tile.title === null ? {} : { title: tile.title })}>
          <div className="spend-win-h"><b>{tile.name} {tile.window}</b><span className="k-num">{tile.value}{tile.unit}</span></div>
          <span className="spend-meter" role="meter" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(tile.percent)} aria-label={`${tile.name} ${tile.window}: ${tile.value}${tile.unit}`}><i style={{ width: `${Math.min(100, Math.max(0, tile.percent))}%` }} /></span>
          <span className="k-note">{tile.detail}</span>
        </div>)}</div></Sec>}
      {view.leadCache == null ? null : <LeadCacheSection cache={view.leadCache} />}
      {view.savings == null ? null : <SavingsSection savings={view.savings} />}
      <p className="k-note" data-not-counted="">Not counted here: {NOT_COUNTED.map(one => one.charAt(0).toLowerCase() + one.slice(1)).join("; ")}. Evals never count toward a limit.</p>
    </div>
    {docked ? <KDock><KButton variant="primary" type="submit" form={formIdOf(edit.target)} name="action" value="save" label="Save limit" /></KDock> : null}
  </KSettingsShell>;
}
