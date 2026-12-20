import React, { useContext, useEffect, useState } from "react";
import { ALL_PROJECTS, projectGrant, widens, type Choice, type Level } from "../../terminal-grants.js";
import { RECOMMENDED_PLUGINS } from "../../recommended-plugins.js";
import type { CheckAccess } from "../../check-access.js";
import { signedIn } from "../../oauth-names.js";
import type { ProjectHoldings } from "../../project-delete.js";
import type { ProjectTool, ToolSpec } from "../../project-tools.js";
import { qualityModeTitle } from "../../quality.js";
import { money } from "../../settings-shared.js";
import type { AcpCheckSectionView, ApprovalRulesView, AutoFinishView, ModePageView, ModelsView, ProjectSettingsView, ReleaseApprovalView, SettingsFacts, ToolsView } from "../../settings-data.js";
import {
  KActs,
  KButton,
  KChip,
  KDisclose,
  KDock,
  KFacts,
  KField,
  KFormRow,
  KIcon,
  KInfoLine,
  KInput,
  KLinkButton,
  KNote,
  KNotice,
  KRadios,
  KSeg,
  KSelect,
  KSettingsShell,
  KSwitch,
  KSwitchInput,
  KTextarea,
} from "../ui/kit/index.js";
import { FastOwnerActsContext, ReauthProof, StepUpField } from "../ui/index.js";
import { keyed } from "../mutation-key.js";
import {
  HiddenPostForm,
  PostButton,
  KCode,
  KSettingsRecord,
  KSettingsSection,
  SettingsAnswer,
  SettingsProjectPicker,
  SettingsRadios,
  SettingsSectionForm,
} from "./settings-form.js";
import { CanvasCaptureSection } from "./canvas-capture-section.js";
import { StandingDirectionsSection } from "./standing-directions-section.js";
import { choiceLabel, CUSTOM_SENTINEL, useModelMenus } from "./models-menus.js";
import { ProjectSkillsSection } from "./project-skills-view.js";
import type {
  CapsViewData,
  ChatAppViewData,
  LeadViewData,
  NetworkRequestData,
  OpenRouterModelsData,
  PhoneViewData,
  PhoneTerminalGrant,
  ProviderKeyRow,
  SettingsBrowserView,
  SettingsProjectChoice,
  SkillLibraryViewData,
  UpdateJournalData,
} from "./settings-types.js";

export { SettingsAreaPageView } from "./settings-area-view.js";

export function ModePageReactView({ view }: { view: ModePageView }): React.ReactElement {
  const [preset, setPreset] = useState("standard");
  return (
    <KSettingsShell
      group="approval"
      title="Operating mode"
      lead="A signed, time-limited mode that lets more run without asking. It ends on its own. Scope changes, agent questions and requested revisions still wait for you."
      sub
      back="/settings/approval"
    >
      <SettingsAnswer said={view.said} problem={view.problem} />
      <KSettingsSection id="mode-now" title="Now">
        {view.live === null ? (
          <KFormRow label="Locked" hint="No mode is signed: every plan and merge waits for a person. That is the default." variant="inline">
            <span className="k-muted">No mode signed</span>
          </KFormRow>
        ) : (
          <>
            <div className="k-srecs">
              <KSettingsRecord
                title={
                  <>
                    {view.name} <KChip word={view.live.name === "hands-off" ? "Hands-off" : "Standard"} tone="done" />
                  </>
                }
                sub={`Signed by ${view.live.signedBy} · ends ${view.live.until}`}
                action={
                  view.approver ? (
                    <PostButton action="/mode/revoke" label="End this mode now" />
                  ) : undefined
                }
              />
            </div>
            <ul className="k-note">
              {view.live.words.map((words, idx) => (
                <li key={idx}>{words}</li>
              ))}
            </ul>
            {view.approver ? <KNote>Ending it is one click: every act it covered goes back to asking a person.</KNote> : null}
          </>
        )}
      </KSettingsSection>

      {!view.approver ? (
        <KNote>An approver of this project signs its operating mode.</KNote>
      ) : (
        <KSettingsSection
          id="mode-sign"
          title={view.live === null ? `Sign a mode for ${view.name}` : `Replace it with a new mode for ${view.name}`}
          lead="Choose what may run without asking. The next page shows every term in words, and your password signs exactly those."
        >
          <HiddenPostForm action="/mode/confirm">
            <KFormRow label="Preset" variant="wide">
              <KRadios
                name="name"
                legend="Preset"
                current={preset}
                onChange={setPreset}
                items={[
                  { value: "standard", label: "Standard", text: "Approvals stay with you." },
                  { value: "hands-off", label: "Hands-off", text: "Tasks you file approve themselves and run with full permissions." },
                ]}
              />
            </KFormRow>
            <KFormRow label="Lasts" hint={`Days, from now: 1 to ${view.maxDays}.`}>
              <KInput id="mode-days" name="days" type="number" defaultValue="1" min={1} max={view.maxDays} aria-label="Lasts, in days" />
            </KFormRow>
            <KFormRow label="Merges" hint={view.hasMergeGrant ? undefined : "Merging by itself needs a merge grant on the project first."}>
              <KSelect
                name="publication"
                aria-label="Merges"
                defaultValue="notify"
                items={[["notify", "Wait for me"], ...(view.hasMergeGrant ? ([["automerge", "Merge when CI passes on the exact commit"]] as const) : [])]}
              />
            </KFormRow>
            <KFormRow label="Tasks I file">
              <KSelect
                name="auto-approve"
                aria-label="Tasks I file"
                defaultValue=""
                items={[["", "The preset’s choice"], ["1", "Approve them as I file them"], ["0", "Wait for their own approval"]]}
              />
            </KFormRow>
            <KFormRow label="Plans" hint="Needs tasks to approve as you file them. Changed scope and open questions still wait for you.">
              <KSelect
                name="plan-auto"
                aria-label="Plans"
                defaultValue="0"
                items={[["0", "Wait for a person"], ["1", "Approve plans that keep what I filed"]]}
              />
            </KFormRow>
            <KFormRow
              label="Approving from a chat app"
              hint="Plans that widen permissions, go past the attempt limit or touch protected paths still open Toolroll."
            >
              <KSelect
                name="chat-approve"
                aria-label="Approving from a chat app"
                defaultValue=""
                items={[["", "Here, with my password"], ["1", "In my paired chat app, two taps"]]}
              />
            </KFormRow>
            <KFormRow label="Failed checks" hint="A repair stays inside the plan you approved. When it can't, or the tries run out, it comes to you.">
              <KSelect
                name="repair-auto"
                aria-label="Failed checks"
                defaultValue=""
                items={[["", "Wait for me to start a repair"], ["1", "Repair them, up to 2 tries"]]}
              />
            </KFormRow>
            <KActs>
              <KButton variant="primary" type="submit" label="Review the terms" />
            </KActs>
          </HiddenPostForm>
        </KSettingsSection>
      )}
    </KSettingsShell>
  );
}

export function ModeConfirmView({ view }: { view: Extract<SettingsBrowserView, { kind: "settings-mode-confirm" }> }): React.ReactElement {
  return (
    <KSettingsShell group="approval" title={`Sign the ${view.modeName} mode`} sub back="/mode">
      <KSettingsSection id="mode-terms" title={`What you sign for ${view.projectName}`}>
        <ul className="k-ssec-lead">
          {view.words.map((line, idx) => (
            <li key={idx}>{line}</li>
          ))}
        </ul>
      </KSettingsSection>
      <SettingsSectionForm
        form={{
          id: "mode-sign-form",
          proof: view.proof,
          action: "/mode/sign",
          native: true,
          hidden: view.hiddenFields,
          save: { label: "Sign it" },
          confirm: `Sign the ${view.modeName} mode for ${view.projectName}`,
          fields: [],
        }}
      />
      <KNote>
        <a className="k-link" href="/mode">
          Back, and sign nothing
        </a>
      </KNote>
    </KSettingsShell>
  );
}

export function ControlPageView({ view }: { view: Extract<SettingsBrowserView, { kind: "settings-control" }> }): React.ReactElement {
  if (view.sub === "connection" && view.connection) {
    const conn = view.connection;
    return (
      <KSettingsShell group="projects" title="Connections" lead={conn.summary} sub back="/control">
        <KSettingsSection id="providers" title="Agents">
          <div className="k-srecs">
            {conn.providers.map((p) => (
              <KSettingsRecord
                key={p.id}
                title={
                  <>
                    {p.name} <KChip word={p.status} />
                  </>
                }
                sub={p.detail}
              />
            ))}
          </div>
        </KSettingsSection>
        <KSettingsSection id="runners" title="Builders">
          {conn.runners.length === 0 ? (
            <KNote>No builders connected yet.</KNote>
          ) : (
            <div className="k-srecs">
              {conn.runners.map((r) => (
                <KSettingsRecord
                  key={r.name}
                  title={
                    <>
                      {r.name} <KChip word={r.state} />
                    </>
                  }
                  sub={r.detail}
                />
              ))}
            </div>
          )}
        </KSettingsSection>
      </KSettingsShell>
    );
  }
  if (view.sub === "instructions-preview" && view.instructionsPreview) {
    const p = view.instructionsPreview;
    return (
      <KSettingsShell group="projects" title="Review agent instructions" sub back="/control">
        <KSettingsSection id="instructions-preview" title={p.skillPath}>
          <pre className="recap">{p.content}</pre>
          <SettingsSectionForm
            form={{
              id: "instructions-approve-form",
              proof: "project-instructions",
              action: "/control/instructions-approve",
              native: true,
              hidden: { repo: p.repo, nonce: p.nonce, fingerprint: p.fingerprint },
              save: { label: "Add these instructions" },
              confirm: "Add agent instructions",
              fields: [],
            }}
          />
        </KSettingsSection>
      </KSettingsShell>
    );
  }
  if (view.sub === "setup-preview" && view.setupPreview) {
    const p = view.setupPreview;
    return (
      <KSettingsShell group="projects" title="Approve project setup" sub back="/control">
        <KSettingsSection id="setup-preview" title="What changes">
          <KFacts
            rows={[
              ["Provider", p.inputs.provider],
              ["Model", p.inputs.model || "(preset default)"],
              ["Check command", <KCode>{p.inputs.command || "(none)"}</KCode>],
              ["Timeout (seconds)", p.inputs.seconds || "(default)"],
            ]}
          />
          {p.models ? (
            <>
              <KNote>{p.models.label}</KNote>
              <KFacts rows={p.models.rows.map((r) => [r.role, <KCode>{r.model}</KCode>] as const)} />
            </>
          ) : null}
          <SettingsSectionForm
            form={{
              id: "setup-approve-form",
              proof: "project-setup",
              action: "/control/setup-approve",
              native: true,
              hidden: {
                repo: p.repo,
                nonce: p.nonce,
                fingerprint: p.fingerprint,
                provider: p.inputs.provider,
                model: p.inputs.model,
                command: p.inputs.command,
                seconds: p.inputs.seconds,
              },
              save: { label: "Approve setup" },
              confirm: "Approve project setup",
              fields: [],
            }}
          />
        </KSettingsSection>
      </KSettingsShell>
    );
  }
  const setup = view.setup!;
  return (
    <KSettingsShell group="projects" title="Builder setup" lead={`Agent, model and preparation command for ${setup.repoName}.`} sub back="/settings/projects">
      <SettingsProjectPicker action="/control" projects={setup.projects} chosen={setup.repo} />
      {setup.connectionDetail ? (
        <KSettingsSection
          id="control-connection"
          title="Connection"
          state={
            <KChip
              word={
                setup.connectionState === "connected"
                  ? "Connected"
                  : setup.connectionState === "unchecked"
                    ? "Not checked"
                    : (setup.connectionState ?? "Not checked")
              }
              {...(setup.connectionState === "connected" ? { tone: "done" as const } : {})}
            />
          }
          lead={setup.connectionDetail}
        >
          <PostButton action="/settings/connection/check" fields={{ provider: setup.provider, return: `/control?provider=${encodeURIComponent(setup.provider)}` }} label="Check again" acts />
        </KSettingsSection>
      ) : null}
      <KSettingsSection id="control-setup" title="Builder settings">
        <HiddenPostForm action="/control/setup-preview" hiddenFields={{ repo: setup.repo }}>
          <KFormRow label="Agent">
            <KSelect name="provider" aria-label="Agent" defaultValue={setup.provider} items={setup.providers} />
          </KFormRow>
          <KFormRow label="Model">
            <KInput id="control-model" name="model" defaultValue={setup.model} />
          </KFormRow>
          <KFormRow label="Check command">
            <KInput id="control-cmd" name="command" defaultValue={setup.command} />
          </KFormRow>
          <KFormRow label="Timeout (seconds)">
            <KInput id="control-sec" name="seconds" type="number" defaultValue={setup.seconds} />
          </KFormRow>
          <KActs>
            <KButton variant="primary" type="submit" label="Review changes" />
            <KLinkButton href="/control/connection" variant="ghost" label="Check connections" />
          </KActs>
        </HiddenPostForm>
      </KSettingsSection>
      <KSettingsSection id="control-instructions" title="Agent instructions">
        <KNote>
          {setup.instructionsInstalled
            ? "Repository instructions are installed."
            : (setup.instructionsNote ?? "Add Toolroll workflow instructions to this repository.")}
        </KNote>
        <PostButton action="/control/instructions-preview" fields={{ repo: setup.repo }} variant="tinted" label="Preview instructions" acts />
      </KSettingsSection>
    </KSettingsShell>
  );
}

export function ModelsPageView({
  view,
  projects,
  repo,
  providerKeys,
  openrouter,
  advancedOn,
  said,
  problem,
}: {
  view: ModelsView;
  projects: readonly SettingsProjectChoice[];
  repo: string;
  providerKeys: readonly ProviderKeyRow[];
  openrouter: OpenRouterModelsData | null;
  advancedOn: boolean;
  said: string | null;
  problem: string | null;
}): React.ReactElement {
  const [query, setQuery] = useState("");
  const [applyPw, setApplyPw] = useState("");
  const [reroutePw, setReroutePw] = useState("");
  const [rolesPw, setRolesPw] = useState("");
  const [acceptPw, setAcceptPw] = useState("");
  const [suggestPw, setSuggestPw] = useState("");
  const [roleChoice, setRoleChoice] = useState<Record<string, string>>({});
  const [customModel, setCustomModel] = useState<Record<string, string>>({});
  const [selectedPreset, setSelectedPreset] = useState(view.preview?.hidden["preset"] ?? view.presets.find((p) => p.inUse)?.name ?? "");
  const needle = query.trim().toLowerCase();
  const manage = view.canManage;
  const backUrl = `/settings/models${view.scope.value === "installation" ? "" : `?scope=${encodeURIComponent(view.scope.value)}`}`;
  const scopeQuery = view.scope.value === "installation" ? "" : `&scope=${encodeURIComponent(view.scope.value)}`;
  const preview = view.preview;
  const previewing = manage && preview !== null && preview.rows.length > 0;
  const inUse = view.inUse === null ? "a custom set" : view.inUse;
  const mainRoles = view.roles.filter((r) => !r.tier);
  const tierRoles = view.roles.filter((r) => r.tier);
  const agents = view.agents ?? { all: true, hidden: 0 };
  // The menus as drawn carry each role's current choice only (view.menusLater): the full ones are read when the menus
  // are opened, the filter is used, or More / Fewer agents is pressed. Switching agents changes the menus in place, so
  // every unsaved choice, model id and the filter stay as they are.
  const roleMenus = useModelMenus(view, manage);
  const [scripted, setScripted] = useState(false);
  useEffect(() => setScripted(true), []);
  const switchAgents = (event: React.MouseEvent) => {
    event.preventDefault();
    roleMenus.toggle();
  };

  const renderRoleSelect = (role: ModelsView["roles"][number]) => {
    if (!manage) {
      return (
        <KFormRow key={role.key} label={role.label}>
          {<span>{role.words}</span>}
        </KFormRow>
      );
    }
    const initial = role.current === "" ? "clear" : role.current;
    const chosen = roleChoice[role.key] ?? initial;
    const isCustom = chosen.endsWith(`|${CUSTOM_SENTINEL}`);
    const customProvider = isCustom ? chosen.slice(0, -(CUSTOM_SENTINEL.length + 1)) : null;
    const customValue = customModel[role.key] ?? "";
    const groups = roleMenus.groupsFor(role);
    const offers = (value: string) => groups.some((g) => `${g.provider}|${CUSTOM_SENTINEL}` === value || g.options.some((o) => `${g.provider}|${o.value}` === value));
    const known = groups.some((g) => g.options.some((o) => `${g.provider}|${o.value}` === role.current));
    // An unsaved choice whose agent the menu no longer lists stays chosen, under its own name.
    const keptChoice = chosen !== "clear" && chosen !== role.current && !offers(chosen);
    const filteredGroups = groups
      .map((g) => {
        const groupMatches = needle !== "" && `${g.label} ${g.provider}`.toLowerCase().includes(needle);
        const options = g.options.filter((opt) =>
          needle === "" || groupMatches || `${g.provider}|${opt.value}` === chosen
            ? true
            : `${opt.label} ${opt.value} ${g.label} ${g.provider}`.toLowerCase().includes(needle),
        );
        const showCustom = needle === "" || groupMatches || chosen === `${g.provider}|${CUSTOM_SENTINEL}`;
        return { ...g, options, showCustom };
      })
      .filter((g) => g.options.length > 0 || g.showCustom);
    return (
      <KFormRow key={role.key} label={role.label} hint={role.current === "" ? role.words : null}>
        <div className="models-role-ctl">
          <span className="k-selw wide">
            <select
              className="k-sel"
              id={`role-${role.key}`}
              {...(isCustom ? {} : { name: role.key })}
              aria-label={role.label}
              value={chosen}
              onChange={(e) => setRoleChoice((prev) => ({ ...prev, [role.key]: e.target.value }))}
            >
              <option value="clear">{role.unset}</option>
              {!known && role.current !== "" ? <option value={role.current}>{role.words} · current</option> : null}
              {keptChoice ? <option value={chosen}>{choiceLabel(chosen, roleMenus.known())}</option> : null}
              {filteredGroups.map((group) => (
                <optgroup key={group.provider} label={group.label}>
                  {group.options.map((opt) => (
                    <option key={`${group.provider}|${opt.value}`} value={`${group.provider}|${opt.value}`}>
                      {opt.label}
                    </option>
                  ))}
                  {group.showCustom ? (
                    <option value={`${group.provider}|${CUSTOM_SENTINEL}`}>
                      {group.options.length === 0 ? "Enter model id…" : "Other model…"}
                    </option>
                  ) : null}
                </optgroup>
              ))}
            </select>
          </span>
          {isCustom && customProvider !== null ? (
            <>
              <input type="hidden" name={role.key} value={`${customProvider}|${customValue.trim()}`} />
              <KInput
                id={`role-${role.key}-custom`}
                aria-label={`${role.label} model id`}
                placeholder={customProvider === "antigravity" ? "Model id (e.g. gemini-4-neon)" : "Exact model id"}
                value={customValue}
                onChange={(e) => setCustomModel((prev) => ({ ...prev, [role.key]: e.target.value }))}
              />
            </>
          ) : null}
        </div>
      </KFormRow>
    );
  };

  const s = view.suggested;
  const scopedHref = (r: string) => `/settings/models?scope=${encodeURIComponent(r)}`;
  const suggestWaiting = s ? s.offers.length + (s.trialOffers ?? []).length : 0;

  return (
    <KSettingsShell group="agents" title="Models" lead="Which model plans, builds and reviews." sub back="/settings/agents">
      <div className="models">
        {(problem ?? view.problem) !== null ? <KNotice>{problem ?? view.problem}</KNotice> : (said ?? view.said) !== null ? <p className="k-note" role="status">{said ?? view.said}</p> : null}
        <SettingsProjectPicker action="/settings/models" projects={projects} chosen={repo} evenOne />

        {manage && preview !== null ? (
          preview.rows.length === 0 ? (
            <KSettingsSection id="preview" title={preview.title}>
              <p className="k-note" role="status">
                Already in use. Nothing would change.
              </p>
              <KActs>
                <KLinkButton sm href={backUrl} label="Back" />
              </KActs>
            </KSettingsSection>
          ) : (
            <div className="models-diff">
              <KSettingsSection id="preview" title={preview.title}>
                <KFacts
                  rows={preview.rows.map((row) => [
                    row.role,
                    <>
                      <KCode>{row.before}</KCode> → <KCode>{row.after}</KCode>
                      {row.notes.length > 0 ? (
                        <>
                          <br />
                          <span className="k-note">{row.notes.join(" ")}</span>
                        </>
                      ) : null}
                    </>,
                  ])}
                />
                <HiddenPostForm id="models-apply" className="models-editor" action="/settings/models/apply" hiddenFields={preview.hidden}>
                  <KNote>Tasks filed from now on use these.</KNote>
                  <StepUpField proof="models-apply" id="models-apply-pw" value={applyPw} onChange={setApplyPw} />
                  <KActs>
                    <KButton variant="primary" docked type="submit" label={`Apply ${preview.rows.length} change${preview.rows.length === 1 ? "" : "s"}`} />
                    <KLinkButton variant="ghost" href={backUrl} label="Cancel" />
                  </KActs>
                </HiddenPostForm>
              </KSettingsSection>
            </div>
          )
        ) : null}

        <KSettingsSection
          id="choice"
          title="Models for new tasks"
          state={`in use: ${inUse}${view.scope.value === "installation" ? "" : ` · ${view.scope.label}`}`}
        >
          {view.scope.options.length >= 2 ? (
            <KFormRow label="Settings for" hint="A project can follow these or choose its own.">
              <form method="get" action="/settings/models" className="models-scope">
                <span className="k-selw wide">
                  <select className="k-sel" id="models-scope" name="scope" aria-label="Settings for" defaultValue={view.scope.value}>
                    {view.scope.options.map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {opt.label}
                      </option>
                    ))}
                  </select>
                </span>
                <KButton sm type="submit" label="Show" />
              </form>
            </KFormRow>
          ) : null}
          {view.unresolved !== null ? <KNotice>{`New tasks can't be filed here yet: ${view.unresolved}`}</KNotice> : null}
          {manage && view.reroutable !== undefined && !view.reroutable.fast && view.reroutable.count > 0 ? (() => {
            const r = view.reroutable;
            const replanCount = r.replanCount;
            return (
              <HiddenPostForm id="models-reroute" className="models-editor" action="/settings/models/apply" hiddenFields={{ scope: view.scope.value, reroute: "1" }}>
                <KInfoLine>
                  {`${r.count} waiting task${r.count === 1 ? "" : "s"} still use earlier models. Moving ${r.count === 1 ? "it" : "them"} to ${r.agentLabel} needs your approval again${replanCount > 0 ? ` and re-plans ${replanCount} drafted plan${replanCount === 1 ? "" : "s"}` : ""}.`}
                </KInfoLine>
                <StepUpField proof="models-apply" id="models-reroute-pw" value={reroutePw} onChange={setReroutePw} />
                <KActs>
                  <KButton type="submit" label={`Re-route ${r.count} task${r.count === 1 ? "" : "s"}`} />
                </KActs>
              </HiddenPostForm>
            );
          })() : null}
          {manage ? (
            <form method="get" action="/settings/models" className="models-presets" id="models-preset">
              {view.scope.value !== "installation" ? <input type="hidden" name="scope" value={view.scope.value} /> : null}
              <KRadios
                name="preset"
                legend="Preset"
                current={selectedPreset}
                onChange={setSelectedPreset}
                items={view.presets.map((p) => ({
                  value: p.name,
                  label: p.label,
                  text: `${p.words}${p.recommended ? " Recommended." : ""}${p.inUse ? " In use." : ""}`,
                }))}
              />
              <KActs>
                <KButton
                  variant={previewing || selectedPreset === "" ? "tinted" : "primary"}
                  docked={!previewing && selectedPreset !== ""}
                  type="submit"
                  label="Review changes"
                />
              </KActs>
            </form>
          ) : (
            <KFacts rows={view.presets.map((p) => [p.label, `${p.words}${p.inUse ? " In use." : ""}`])} />
          )}
          {view.newer.length > 0 ? (
            <>
              <div className="k-grp">Newer models</div>
              {view.newer.map((n) => (
                <KFormRow key={`${n.from}->${n.to}`} label={n.name} hint={`Newer than ${n.from}, used by ${n.roles}.`} variant="inline">
                  {manage ? (
                    <KLinkButton
                      sm
                      href={`/settings/models?switch=${encodeURIComponent(n.from)}&to=${encodeURIComponent(n.to)}${scopeQuery}`}
                      label="Switch to it"
                    />
                  ) : null}
                </KFormRow>
              ))}
            </>
          ) : null}

          <div id="models-roles">
          <KDisclose summary="Model for each role" open={agents.all && agents.hidden > 0} onToggle={(open) => { if (open) roleMenus.load(); }}>
            <KField label="Filter models">
              {(ids) => (
                <KInput id={ids.id} name="filter" placeholder="Filter by model name or provider…" value={query} onFocus={() => roleMenus.load()} onChange={(e) => setQuery(e.target.value)} />
              )}
            </KField>
            {agents.hidden > 0 ? (
              <KLinkButton
                sm
                variant="ghost"
                role={manage ? "button" : undefined}
                href={roleMenus.showAll ? `${backUrl}#models-roles` : `/settings/models?agents=all${scopeQuery}#models-roles`}
                label={roleMenus.showAll ? "Fewer agents" : "More agents"}
                onClick={manage ? switchAgents : undefined}
              />
            ) : manage && view.menusLater === true && !scripted ? (
              <KLinkButton sm variant="ghost" href={`/settings/models?menus=1${scopeQuery}#models-roles`} label="All models" />
            ) : null}
            {roleMenus.wait === "loading" ? <KNote>Loading models…</KNote> : null}
            {roleMenus.wait === "failed" ? (
              <KNotice>
                {"Models couldn't load. "}
                <KButton variant="ghost" sm label="Try again" onClick={() => roleMenus.load()} />
              </KNotice>
            ) : null}
            {manage ? (
              <HiddenPostForm action="/settings/models/agent" className="models-editor" hiddenFields={{ scope: view.scope.value, digest: view.scope.digest }}>
                {mainRoles.map(renderRoleSelect)}
                {tierRoles.length > 0 ? (
                  <>
                    <div className="k-grp">By task size</div>
                    {tierRoles.map(renderRoleSelect)}
                  </>
                ) : null}
                <KNote>
                  {view.reroutable?.fast
                    ? "Waiting tasks move to these models and need your approval again. Running and claimed tasks keep theirs."
                    : "Waiting, running and claimed tasks keep the models they were filed with until you re-route them."}
                </KNote>
                <StepUpField proof="models-agent" id="models-agent-pw" value={rolesPw} onChange={setRolesPw} />
                <KActs>
                  <KButton type="submit" label="Save models" />
                </KActs>
              </HiddenPostForm>
            ) : (
              <div className="models-editor">
                {mainRoles.map(renderRoleSelect)}
                {tierRoles.length > 0 ? (
                  <>
                    <div className="k-grp">By task size</div>
                    {tierRoles.map(renderRoleSelect)}
                  </>
                ) : null}
              </div>
            )}
          </KDisclose>
          </div>

          <KDisclose summary="How tasks are sized">
            <div className="models-sizing">
              <p>
                Each task is sized once, when it is filed. {view.sizing.classifier} If it doesn't answer within 5 seconds, the size comes from the description.
              </p>
              <KFacts
                rows={[
                  ["Small", `${view.sizing.small}. Built by the builder for small tasks, with no plan.`],
                  ["Routine", `${view.sizing.routine}. Planned and built by the planner and builder for routine tasks.`],
                  ["Large or risky", `Large: ${view.sizing.large}. Risky: ${view.sizing.risky} Planned and built by the large or risky models.`],
                ]}
              />
              <p>{view.routing}</p>
              <p>
                Changing a model never re-sizes a task, and running or claimed tasks keep their sealed route. One exception: an older build review saved without
                its own route uses the reviewer set here now.
              </p>
              {view.waiting.length > 0 ? (
                <p>
                  {view.waiting.length} plan{view.waiting.length === 1 ? "" : "s"} waiting for approval keep the models they were filed with:{" "}
                  {view.waiting.map((w, idx) => (
                    <React.Fragment key={w.taskId}>
                      {idx > 0 ? ", " : null}
                      <a className="k-link" href={`/t/${encodeURIComponent(w.taskId)}`}>
                        {w.title}
                      </a>
                    </React.Fragment>
                  ))}
                  .
                </p>
              ) : null}
            </div>
          </KDisclose>
        </KSettingsSection>

        {s !== undefined ? (
          <KSettingsSection id="suggested" title="Suggested" state={suggestWaiting === 0 ? undefined : `${suggestWaiting} to review`}>
            {s.review !== null ? (
              "stale" in s.review ? (
                <>
                  <KNotice>This suggestion is out of date: its results, a price or Models changed since. Nothing was saved.</KNotice>
                  <KActs>
                    <KLinkButton sm href={`${scopedHref(s.review.repo)}#models-suggested`} label="Back" />
                  </KActs>
                </>
              ) : (
                <div className="models-diff">
                  <KFacts
                    rows={[
                      ["Change", s.review.title],
                      ["Evidence", brLines(s.review.evidence)],
                      ["Prices", s.review.prices],
                      ["Switches back", brLines(s.review.terms)],
                    ]}
                  />
                  {manage ? (
                    <HiddenPostForm action="/settings/models/accept" className="models-editor" hiddenFields={{ scope: s.review.repo, id: s.review.id }}>
                      <KNote>Every task is still approved, and keeps the model it was approved with.</KNote>
                      <StepUpField proof="models-rules" id="models-accept-pw" value={acceptPw} onChange={setAcceptPw} />
                      <KActs>
                        <KButton type="submit" label={s.review.save} />
                        <KLinkButton variant="ghost" href={`${scopedHref(s.review.repo)}#models-suggested`} label="Cancel" />
                      </KActs>
                    </HiddenPostForm>
                  ) : null}
                </div>
              )
            ) : null}
            {s.offers.length === 0 && s.rules.length === 0 && (s.trialOffers ?? []).length === 0 && (s.trials ?? []).length === 0 && s.review === null ? (
              <KNote>
                {s.repo === null
                  ? "No suggestions yet. Choose a project above to see its own."
                  : "No suggestions yet. When a cheaper model's results on this project's small or routine tasks match the configured model's, it's suggested here."}
              </KNote>
            ) : null}
            {s.offers.map((one) => (
              <KFormRow key={one.id} label={s.repo === null ? `${one.title} · ${one.project}` : one.title} hint={one.words} variant="top">
                {manage ? (
                  <KActs>
                    <KLinkButton sm href={`${scopedHref(one.repo)}&suggestion=${encodeURIComponent(one.id)}#models-suggested`} label="Review change" />
                    <PostButton action="/settings/models/not-now" fields={{ scope: one.repo, id: one.id }} variant="ghost" label="Not now" />
                  </KActs>
                ) : null}
              </KFormRow>
            ))}
            {(s.trialOffers ?? []).map((one) => (
              <KFormRow key={one.id} label={s.repo === null ? `${one.title} · ${one.project}` : one.title} hint={one.words} variant="top">
                {manage ? (
                  <KActs>
                    <HiddenPostForm action="/settings/models/try" hiddenFields={{ scope: one.repo, id: one.id }}>
                      <StepUpField proof="models-rules" value={acceptPw} onChange={setAcceptPw} />
                      <KButton sm type="submit" label={one.save} />
                    </HiddenPostForm>
                    <PostButton action="/settings/models/not-now" fields={{ scope: one.repo, id: one.id }} variant="ghost" label="Not now" />
                  </KActs>
                ) : null}
              </KFormRow>
            ))}
            {s.rules.length > 0 ? (
              <>
                <div className="k-grp">Rules in use</div>
                {s.rules.map((one) => (
                  <KFormRow key={one.id} label={s.repo === null ? `${one.title} · ${one.project}` : one.title} hint={one.words} variant="top">
                    {!manage || one.state === "ended" ? null : one.state === "paused" ? (
                      <KActs>
                        <HiddenPostForm action="/settings/models/keep" hiddenFields={{ scope: one.repo, rule: String(one.id) }}>
                          <StepUpField proof="models-rules" value={acceptPw} onChange={setAcceptPw} />
                          <KButton sm type="submit" label="Keep" />
                        </HiddenPostForm>
                        <PostButton action="/settings/models/turn-off" fields={{ scope: one.repo, rule: String(one.id) }} variant="ghost" label="Drop" />
                      </KActs>
                    ) : (
                      <PostButton action="/settings/models/turn-off" fields={{ scope: one.repo, rule: String(one.id) }} label="Turn off" />
                    )}
                  </KFormRow>
                ))}
              </>
            ) : null}
            {(s.trials ?? []).length > 0 ? (
              <>
                <div className="k-grp">Trials</div>
                {(s.trials ?? []).map((one) => (
                  <KFormRow key={one.id} label={s.repo === null ? `${one.title} · ${one.project}` : one.title} hint={one.words} variant="top">
                    {!manage || !one.live ? null : (
                      <PostButton action="/settings/models/stop" fields={{ scope: one.repo, rule: String(one.id) }} label="Stop" />
                    )}
                  </KFormRow>
                ))}
              </>
            ) : null}
            {s.suggest !== null && s.repo !== null ? (
              <KFormRow
                label="Suggest cheaper models"
                hint={
                  s.suggest.on
                    ? "On. When a cheaper model does as well on this project's small or routine tasks, it's suggested here. Nothing changes until you accept it."
                    : "Off. No new suggestions for this project."
                }
                variant="inline"
              >
                {!manage ? null : s.suggest.on ? (
                  <PostButton action="/settings/models/suggest-off" fields={{ scope: s.repo }} label="Turn off" />
                ) : (
                  <HiddenPostForm action="/settings/models/suggest-on" hiddenFields={{ scope: s.repo }}>
                    <StepUpField proof="models-rules" id="models-suggest-pw" value={suggestPw} onChange={setSuggestPw} />
                    <KButton sm type="submit" label="Turn on" />
                  </HiddenPostForm>
                )}
              </KFormRow>
            ) : null}
          </KSettingsSection>
        ) : null}

        {view.recent.length > 0 ? (
          <KSettingsSection id="recent" title="Recent work">
            {view.recent.map((one, idx) => (
              <KFormRow
                key={`${one.taskId}-${idx}`}
                label={one.role}
                hint={one.ranOn === "not reported" ? `Set to ${one.chosen} · actual model not reported` : `Set to ${one.chosen} → ran on ${one.ranOn}`}
                variant="inline"
              >
                <a className="k-link k-mono" href={`/t/${encodeURIComponent(one.taskId)}`}>
                  {one.taskId}
                </a>
              </KFormRow>
            ))}
          </KSettingsSection>
        ) : null}

        {view.acpCheck ? (
          <CheckAgentSection acpCheck={view.acpCheck} csrf={view.csrf} canManage={manage} defaultRepo={view.scope.value !== "installation" ? view.scope.value : view.acpCheck.projects[0]?.repo ?? ""} />
        ) : null}

        <KSettingsSection id="tools" title="AI tools on this computer">
          {view.runtimes.length === 0 ? (
            <KNote>No Claude, Codex or Gemini CLI found on this computer yet.</KNote>
          ) : (
            view.runtimes.map((one) => {
              const state =
                one.installed === null ? "Version unknown" : one.behind ? `${one.installed} · ${one.latest} available` : `${one.installed} · up to date`;
              return (
                <KFormRow key={one.tool} label={one.name} hint={one.problem === null ? state : `${state} · ${one.problem}`} variant="inline">
                  {manage && one.behind && one.updateCommand !== null ? (
                    <PostButton action="/settings/models/update" fields={{ tool: one.tool }} label={`Update ${one.name}`} />
                  ) : one.behind ? (
                    <span className="k-note">Update it the way you installed it</span>
                  ) : null}
                </KFormRow>
              );
            })
          )}
          {manage ? (
            <>
              <KFormRow label="Check for new versions" hint={`Checked ${view.watch.checkedAt ?? "never"}.`} variant="inline">
                <PostButton action="/settings/models/check" label="Check now" />
              </KFormRow>
              <KFormRow
                label="Automatic checks"
                hint={`${view.watch.enabled ? "On" : "Off"}. Every 6 hours, with a message when a new model or CLI update appears. Uses public lists and sends nothing about you or your projects.`}
                variant="inline"
              >
                <PostButton action="/settings/models/watch" fields={{ enabled: view.watch.enabled ? "0" : "1" }} label={view.watch.enabled ? "Turn off" : "Turn on"} />
              </KFormRow>
            </>
          ) : (
            <KNote>Checked {view.watch.checkedAt ?? "never"}.</KNote>
          )}
        </KSettingsSection>

        {view.fresh.length > 0 ? (
          <KSettingsSection id="new" title="New models">
            {view.fresh.map((m) => (
              <KFormRow
                key={m.id}
                label={m.name}
                hint={`${m.inputUsd === null && m.outputUsd === null ? "price not listed" : `$${m.inputUsd ?? 0} / $${m.outputUsd ?? 0} per 1M tokens`}${m.releasedAt === null ? "" : ` · released ${m.releasedAt.slice(0, 10)}`}`}
                variant="inline"
              >
                <KChip word="New" />
              </KFormRow>
            ))}
          </KSettingsSection>
        ) : null}

        {view.chat !== null ? (
          <KFormRow label="Chat" hint={view.chat.words} variant="inline">
            <KLinkButton sm variant="ghost" href="/settings/lead" label="Change" />
          </KFormRow>
        ) : null}

        {advancedOn && providerKeys.length > 0 ? (
          <KSettingsSection id="models-providers" title="Provider status">
            <div className="k-srecs">
              {providerKeys.map((p) => (
                <KSettingsRecord
                  key={p.provider}
                  title={
                    <>
                      {p.name} <KChip word={p.statusWords} tone={p.statusTone === "ok" ? "done" : p.statusTone === "bad" ? "failed" : ""} />
                    </>
                  }
                  sub={p.detail}
                />
              ))}
            </div>
          </KSettingsSection>
        ) : null}

        {openrouter && openrouter.configured ? (
          <KSettingsSection id="openrouter-models" title="OpenRouter models">
            {openrouter.note ? <KNote>{openrouter.note}</KNote> : null}
            <div className="k-srecs">
              {openrouter.models
                .filter((m) => (needle === "" ? true : `${m.label} ${m.id}`.toLowerCase().includes(needle)))
                .map((m) => (
                  <KSettingsRecord
                    key={m.id}
                    title={
                      <>
                        {m.label} {openrouter.pinnedModel === m.id ? <KChip word="Active" tone="done" /> : null}
                      </>
                    }
                    sub={`${m.id} · ${m.context} · ${m.price}`}
                  />
                ))}
            </div>
          </KSettingsSection>
        ) : null}
      </div>
      {manage && previewing ? (
        <KDock>
          <KButton variant="primary" type="submit" form="models-apply" label={`Apply ${preview!.rows.length} change${preview!.rows.length === 1 ? "" : "s"}`} />
        </KDock>
      ) : manage && !previewing ? (
        <KDock>
          <KButton variant="primary" type="submit" form="models-preset" label="Review changes" />
        </KDock>
      ) : null}
    </KSettingsShell>
  );
}

/** Check an ACP agent from the console, with billing choice (Subscription or Metered) and budget-refusal recovery (B8). */
function CheckAgentSection({
  acpCheck,
  csrf,
  canManage,
  defaultRepo,
}: {
  acpCheck: AcpCheckSectionView;
  csrf: string;
  canManage: boolean;
  defaultRepo: string;
}): React.ReactElement {
  const initialAgent = acpCheck.agents.find((a) => a.id === "antigravity") ?? acpCheck.agents[0];
  const [provider, setProvider] = useState(initialAgent?.id ?? "antigravity");
  const [model, setModel] = useState(initialAgent?.defaultModel ?? "");
  const [runner, setRunner] = useState(acpCheck.runners[0] ?? "");
  const [repo, setRepo] = useState(defaultRepo);
  const [billing, setBilling] = useState<"subscription" | "metered">(initialAgent?.billing ?? "subscription");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [said, setSaid] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [recovery, setRecovery] = useState<{ switchBilling?: "subscription"; spendHref: string } | null>(null);

  const selected = acpCheck.agents.find((a) => a.id === provider) ?? initialAgent;
  const pickProvider = (next: string) => {
    setProvider(next);
    const hit = acpCheck.agents.find((a) => a.id === next);
    if (hit) {
      setModel(hit.defaultModel);
      setBilling(hit.billing);
    }
    setProblem(null);
    setRecovery(null);
  };

  const runCheck = async (overrideBilling?: "subscription" | "metered") => {
    const chosenBilling = overrideBilling ?? billing;
    if (overrideBilling !== undefined) setBilling(overrideBilling);
    setBusy(true);
    setSaid(null);
    setProblem(null);
    setRecovery(null);
    try {
      const fields = new URLSearchParams({
        csrf,
        provider,
        model: model.trim(),
        billing: chosenBilling,
        ...(runner !== "" ? { runner } : {}),
        ...(repo !== "" ? { repo } : {}),
        ...(acpCheck.needsPassword ? { password } : {}),
      });
      const response = await fetch("/engine/agents/attest", {
        method: "POST",
        credentials: "same-origin",
        headers: keyed({ "content-type": "application/x-www-form-urlencoded", accept: "application/json" }),
        body: fields.toString(),
      });
      const data = (await response.json()) as {
        ok?: boolean;
        id?: number;
        billing?: "subscription" | "metered";
        error?: string;
        recovery?: { switchBilling?: "subscription"; spendHref: string };
      };
      if (response.ok && data.ok) {
        const modeWord = data.billing === "subscription" ? "Subscription" : "Metered";
        setSaid(`Check #${data.id} queued for ${selected?.name ?? provider} · ${model.trim()} (${modeWord}).`);
        setPassword("");
      } else {
        setProblem(data.error ?? "Check agent could not start.");
        setRecovery(data.recovery ?? null);
      }
    } catch {
      setProblem("Could not reach Toolroll to start Check agent.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <KSettingsSection id="check-agent" title="Check agent" lead="Verify an agent on this computer and declare how its model is billed.">
      {said !== null ? <KInfoLine>{said}</KInfoLine> : null}
      {problem !== null ? (
        <div className="k-form" data-check-agent-error="">
          <KNotice>{problem}</KNotice>
          {recovery !== null ? (
            <KActs>
              {recovery.switchBilling === "subscription" ? (
                <KButton sm type="button" label="Switch to Subscription and check" busy={busy ? "Checking…" : false} disabled={busy} onClick={() => void runCheck("subscription")} />
              ) : null}
              <KLinkButton sm variant="ghost" href={recovery.spendHref} label="Open Spend" />
            </KActs>
          ) : null}
        </div>
      ) : null}
      {canManage ? (
        acpCheck.runners.length === 0 ? (
          <KNote>No computer is connected to run checks yet.</KNote>
        ) : (
          <form
            className="k-form"
            data-check-agent-form=""
            onSubmit={(event) => {
              event.preventDefault();
              void runCheck();
            }}
          >
            <KField label="Agent">
              {({ id }) => (
                <KSelect
                  id={id}
                  name="provider"
                  wide
                  value={provider}
                  onChange={(e) => pickProvider(e.target.value)}
                  items={acpCheck.agents.map((a) => [a.id, a.name] as const)}
                />
              )}
            </KField>
            <KField label="Model" {...(selected && selected.models.length > 0 ? { hint: `Known models: ${selected.models.slice(0, 4).join(", ")}` } : {})}>
              {({ id }) => (
                <KInput id={id} name="model" value={model} onChange={(e) => setModel(e.target.value)} required placeholder="gemini-4-neon" autoCapitalize="none" spellCheck={false} />
              )}
            </KField>
            {acpCheck.runners.length > 1 ? (
              <KField label="Computer">
                {({ id }) => (
                  <KSelect id={id} name="runner" wide value={runner} onChange={(e) => setRunner(e.target.value)} items={acpCheck.runners.map((r) => [r, r] as const)} />
                )}
              </KField>
            ) : null}
            {acpCheck.projects.length > 0 ? (
              <KField label="Project network">
                {({ id }) => (
                  <KSelect
                    id={id}
                    name="repo"
                    wide
                    value={repo}
                    onChange={(e) => setRepo(e.target.value)}
                    items={acpCheck.projects.map((p) => [p.repo, p.name] as const)}
                  />
                )}
              </KField>
            ) : null}
            <KRadios
              name="billing"
              legend="Billing"
              current={billing}
              onChange={(next) => setBilling(next === "metered" ? "metered" : "subscription")}
              items={[
                { value: "subscription", label: "Subscription", text: "Included in your plan. No dollar cap needed." },
                { value: "metered", label: "Metered", text: "Billed by usage under your Spend caps." },
              ]}
            />
            {acpCheck.needsPassword ? (
              <KField label="Password">
                {({ id }) => (
                  <KInput id={id} name="password" type="password" value={password} onChange={(e) => setPassword(e.target.value)} required autoComplete="current-password" />
                )}
              </KField>
            ) : null}
            <KActs>
              <KButton type="submit" label="Check agent" busy={busy ? "Checking…" : false} disabled={busy || model.trim() === ""} />
            </KActs>
          </form>
        )
      ) : null}
      {acpCheck.recent.length > 0 ? (
        <>
          <div className="k-grp">Recent checks</div>
          {acpCheck.recent.map((one) => (
            <KFormRow
              key={one.id}
              label={`${one.name} · ${one.model}`}
              hint={one.result ?? `${one.runner} · ${one.state}`}
              variant="inline"
            >
              <KActs>
                <KChip word={one.state === "passed" ? "Passed" : one.state === "failed" ? "Failed" : one.state === "running" ? "Running" : "Queued"} tone={one.state === "passed" ? "done" : one.state === "failed" ? "failed" : one.state === "running" ? "live" : ""} />
                {one.budgetRefusal ? <KLinkButton sm variant="ghost" href="/spend" label="Open Spend" /> : null}
              </KActs>
            </KFormRow>
          ))}
        </>
      ) : null}
    </KSettingsSection>
  );
}

/** Lines one under another, each in its own span. */
const brLines = (lines: readonly string[]) => lines.map((line, i) => <React.Fragment key={i}>{i > 0 ? <br /> : null}<span>{line}</span></React.Fragment>);
const slugOf = (text: string): string =>
  text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");

function toolCmdLine(spec: ToolSpec): string {
  if (spec.transport === "http") return `${spec.url}${spec.bearer === null ? "" : ` (signs in with ${spec.bearer})`}`;
  return [spec.command, ...spec.args].map((part) => (/^[A-Za-z0-9@%+=:,./_-]+$/.test(part ?? "") ? part : JSON.stringify(part))).join(" ");
}

function toolStandingView(tool: ProjectTool, secretsSet: readonly string[]): { ready: boolean; words: string } {
  const missing = tool.spec.secrets.filter((one) => !one.optional && !secretsSet.includes(one.name)).map((one) => one.name);
  if (missing.length > 0) return { ready: false, words: `Needs ${missing.join(", ")}` };
  if (tool.lastTest === null) return { ready: true, words: "Not tested yet" };
  if (!tool.lastTest.ok) return { ready: false, words: "Last test failed" };
  return { ready: true, words: `Working · ${tool.lastTest.tools.length} tool${tool.lastTest.tools.length === 1 ? "" : "s"}` };
}

function credentialModeView(
  spec: ToolSpec,
  secretsSet: readonly string[],
): { mode: "run-token" | "held-key" | "no-key"; words: string; detail: string | null } | null {
  const mints = (secretsSet.includes("OAUTH_REFRESH_TOKEN") || secretsSet.includes("OAUTH_ACCESS_TOKEN")) && secretsSet.includes("OAUTH_CLIENT_ID");
  if (spec.secrets.every((one) => one.optional && !secretsSet.includes(one.name))) { return { mode: "no-key", words: "No key needed", detail: null }; }
  if (signedIn(spec) && mints) {
    return {
      mode: "run-token",
      words: "Short-lived token per run",
      detail: "Each run gets its own access token when it starts, revoked or left to expire when it ends. The refresh token stays with Toolroll.",
    };
  }
  if (spec.secrets.some((one) => !one.optional && !secretsSet.includes(one.name))) return null;
  return {
    mode: "held-key",
    words: "Key held by Toolroll",
    detail: "Runs reach this tool through Toolroll, which adds the key. The key never enters a build.",
  };
}

export function ToolsPageView({
  view,
  projects,
  canManage = true,
  said,
  problem,
}: {
  view: ToolsView;
  projects: readonly SettingsProjectChoice[];
  canManage?: boolean;
  said: string | null;
  problem: string | null;
}): React.ReactElement {
  const manage = canManage;
  const base = { repo: view.repo, shown: view.repo };
  const to = ` to ${view.project}`;
  const keptIn = view.storage === undefined || view.storage.filesOnly ? "Secrets stay on this computer" : view.storage.words.replace(/\.$/, "");
  const connecting = manage && view.connections.length > 0;
  const atButton = connecting && view.wanted !== null && view.connections.some((one) => one.id === view.wanted) && Boolean(problem);
  const ordered = [...view.connections.filter((one) => one.id === view.wanted), ...view.connections.filter((one) => one.id !== view.wanted)];
  const elsewhereOffers = view.connections
    .filter((one) => one.state === "connected")
    .flatMap((one) => (view.others ?? []).filter((other) => other.open.includes(one.id)).map((other) => ({ conn: one, other })));

  return (
    <KSettingsShell group="projects" title="Tools" lead={`What builds can use in ${view.project}.`} sub back="/settings/projects">
      {atButton ? null : <SettingsAnswer said={said} problem={problem} />}
      <SettingsProjectPicker action="/settings/tools" projects={projects} chosen={view.repo} evenOne />

      <KSettingsSection
        id="tools"
        title={`Tools in ${view.project}`}
        lead={`Builds in ${view.project} use exactly these tools. MCP servers set up elsewhere on this computer aren't used.`}
      >
        {view.storage?.problem !== undefined ? <KNotice>{view.storage.problem}</KNotice> : null}
        {view.tools.length === 0 ? (
          <KNote>No tools yet. Builds in this project get none.</KNote>
        ) : (
          <div className="k-srecs">
            {view.tools.map((one) => {
              const { tool, secretsSet } = one;
              const standing = toolStandingView(tool, secretsSet);
              const mode = credentialModeView(tool.spec, secretsSet);
              const research = view.connections.find((c) => c.id === tool.name && c.state === "connected")?.research ?? null;
              const tested = tool.lastTest?.ok
                ? `${tool.lastTest.at.slice(0, 16).replace("T", " ")} UTC: ${tool.lastTest.tools.join(", ") || "it lists no tools"}`
                : null;
              const cmd = toolCmdLine(tool.spec);
              return (
                <KSettingsRecord
                  key={tool.name}
                  id={`tool-${tool.name}`}
                  data-ready={String(standing.ready)}
                  title={
                    <>
                      <span>{tool.name}</span> <KChip word={standing.words} tone={standing.ready ? "done" : ""} />
                    </>
                  }
                  sub={
                    <>
                      {tool.spec.about}
                      {mode === null ? null : (
                        <>
                          {" · "}
                          <span data-credential={mode.mode}>{mode.words}</span>
                        </>
                      )}
                    </>
                  }
                  action={
                    manage ? (
                      <PostButton action="/settings/tools/change" fields={{ ...base, action: "test", name: tool.name }} aria-label={`Test ${tool.name} in ${view.project}`} label="Test" />
                    ) : null
                  }
                >
                  <>
                    {tool.lastTest !== null && !tool.lastTest.ok ? <KNotice>{tool.lastTest.problem ?? "The last test failed."}</KNotice> : null}
                    {research !== null ? (
                      <>
                        <KInfoLine>{research}</KInfoLine>
                        {manage ? (
                          <SettingsSectionForm
                            form={{
                              id: `reconnect-${slugOf(tool.name)}`,
                              proof: "tools-connect",
                              action: "/settings/tools/connect",
                              native: true,
                              hidden: { ...base, service: tool.name, access: "read" },
                              save: { label: "Reconnect read-only", variant: "tinted" },
                              confirm: `Reconnect ${tool.name} read-only for ${view.project}`,
                              fields: [],
                            }}
                          />
                        ) : null}
                      </>
                    ) : null}
                    {manage && !signedIn(tool.spec)
                      ? tool.spec.secrets.map((secret) => {
                          const set = secretsSet.includes(secret.name);
                          const id = `secret-${slugOf(tool.name)}-${slugOf(secret.name)}`;
                          return (
                            <KDisclose key={secret.name} summary={set ? `Replace ${secret.name}` : `Set ${secret.name}${secret.optional ? " (optional)" : ""}`}>
                              <SettingsSectionForm
                                form={{
                                  id,
                                  proof: "tools-change",
                                  action: "/settings/tools/change",
                                  gate: true,
                                  hidden: { ...base, action: "secret", name: tool.name, secret: secret.name },
                                  save: { label: `Save ${secret.name}` },
                                  confirm: `Set ${secret.name} for ${tool.name} in ${view.project}`,
                                  fields: [],
                                }}
                              >
                                <KFormRow label={secret.name} hint="Stored privately on this computer and never shown again.">
                                  <KInput
                                    id={`${id}-value`}
                                    type="password"
                                    name="value"
                                    autoComplete="off"
                                    spellCheck={false}
                                    autoCapitalize="none"
                                    data-so-secret=""
                                    data-1p-ignore=""
                                    data-lpignore="true"
                                    data-bwignore=""
                                    data-form-type="other"
                                    required
                                    aria-label={secret.name}
                                  />
                                </KFormRow>
                              </SettingsSectionForm>
                            </KDisclose>
                          );
                        })
                      : null}
                    <KDisclose summary="Details">
                      <KFacts
                        rows={[
                          ...(mode?.detail == null ? [] : [["Keys", mode.detail] as const]),
                          ["Starts", <KCode>{cmd}</KCode>],
                          ["Added", `From ${tool.source} · by ${tool.createdBy}`],
                          ...(tested === null ? [] : [["Last test", tested] as const]),
                        ]}
                      />
                    </KDisclose>
                    {manage ? (
                      <PostButton action="/settings/tools/change" fields={{ ...base, action: "remove", name: tool.name }} variant="danger" label={`Remove from ${view.project}`} acts />
                    ) : null}
                  </>
                </KSettingsRecord>
              );
            })}
          </div>
        )}
        <ul className="k-note">
          <li>Adding or removing a tool takes it away from every build right away.</li>
          <li>{keptIn}, are never shown again, and go only to the tool that needs them.</li>
          <li>Reviewers and the lead chat never get tools. Gemini builds don't use tools yet.</li>
        </ul>
      </KSettingsSection>

      {connecting ? (
        <KSettingsSection id="connect" title={`Connect${to}`} lead="Sign in on the service's own page. Toolroll asks for your password once you pick one.">
          <div className="k-srecs">
            {ordered.map((conn) => {
              const connected = conn.state === "connected";
              if (conn.state === "taken") { return <KSettingsRecord key={conn.id} id={`connect-${conn.id}`} data-state={conn.state} title={conn.label} sub="Added another way" />; }
              const label = connected ? (conn.local ? "Connect again" : "Sign in again") : "Connect";
              const confirm = connected && !conn.local ? `Sign in to ${conn.label} again for ${view.project}` : `Connect ${conn.label}${to}`;
              return (
                <KSettingsRecord
                  key={conn.id}
                  id={`connect-${conn.id}`}
                  data-state={conn.state}
                  title={
                    <>
                      <span>{conn.label}</span> {connected ? <KChip word="Connected" tone="done" /> : null}
                    </>
                  }
                  sub={connected ? "" : conn.about}
                  action={
                    <SettingsSectionForm
                      form={{
                        id: `connect-${conn.id}-form`,
                        proof: "tools-connect",
                        action: "/settings/tools/connect",
                        native: true,
                        hidden: { ...base, ...(view.kit === null ? {} : { kit: view.kit }), service: conn.id },
                        save: { label, variant: conn.id === view.wanted ? "primary" : "tinted" },
                        confirm,
                        fields: [],
                      }}
                    />
                  }
                >
                  {conn.id === view.wanted && atButton ? (
                    <p className="k-notice" id="connect-problem" role="alert" tabIndex={-1} autoFocus>
                      <KIcon name="alert" small /><span>{problem}</span>
                    </p>
                  ) : null}
                </KSettingsRecord>
              );
            })}
          </div>
        </KSettingsSection>
      ) : null}

      {connecting && elsewhereOffers.length > 0 ? (
        <KSettingsSection
          id="connect-elsewhere"
          title="Also connect to another project"
          lead="Signs in again for that project. Tokens are never copied between projects."
        >
          {elsewhereOffers.map(({ conn, other }) => (
            <SettingsSectionForm
              key={`${conn.id}:${other.repo}`}
              form={{
                id: `also-${slugOf(conn.id)}-${slugOf(other.project)}`,
                proof: "tools-connect",
                action: "/settings/tools/connect",
                native: true,
                hidden: { ...base, ...(view.kit === null ? {} : { kit: view.kit }), also: `${conn.id}:${other.repo}` },
                save: { label: `Also connect ${conn.label} to ${other.project}`, variant: "tinted" },
                confirm: `Connect ${conn.label} to ${other.project}`,
                fields: [],
              }}
            />
          ))}
        </KSettingsSection>
      ) : null}

      {manage ? (
        <KSettingsSection id="add" title="Add a tool">
          {view.catalog.length > 0 ? (
            <SettingsSectionForm
              form={{
                id: "tools-add-catalog",
                proof: "tools-change",
                action: "/settings/tools/change",
                hidden: { ...base, action: "add-catalog" },
                save: { label: `Add${to}`, variant: "tinted" },
                confirm: `Add a tool${to}`,
                fields: [
                  {
                    kind: "select",
                    id: "tools-catalog",
                    name: "catalog",
                    label: "Common tools",
                    current: view.catalog[0]?.name ?? "",
                    layout: "wide",
                    items: view.catalog.map((one) => [one.name, `${one.label}: ${one.about}`] as const),
                  },
                ],
              }}
            />
          ) : null}
          <KDisclose summary="Add your own">
            <SettingsSectionForm
              form={{
                id: "tools-add-custom",
                proof: "tools-change",
                action: "/settings/tools/change",
                hidden: { ...base, action: "add-custom" },
                save: { label: `Add${to}`, variant: "tinted" },
                confirm: `Add your own tool${to}`,
                fields: [
                  {
                    kind: "input",
                    id: "tools-custom-name",
                    name: "name",
                    label: "Name",
                    hint: "Lowercase letters, numbers, - and _.",
                    placeholder: "for example: postgres",
                    required: true,
                  },
                  {
                    kind: "select",
                    id: "tools-custom-transport",
                    name: "transport",
                    label: "It runs as",
                    current: "stdio",
                    items: [["stdio", "A program on this computer"], ["http", "A web address"]],
                  },
                  {
                    kind: "input",
                    id: "tools-custom-target",
                    name: "target",
                    label: "Command or address",
                    placeholder: "npx -y some-mcp-server@1.2.3, or https://…",
                    required: true,
                    layout: "wide",
                  },
                  {
                    kind: "input",
                    id: "tools-custom-secrets",
                    name: "secrets",
                    label: "Secrets it needs",
                    hint: "Names, comma separated. For a web address, the first one is sent as its sign-in token. Set each value after adding.",
                    placeholder: "for example: DATABASE_URL",
                  },
                ],
              }}
            />
          </KDisclose>
        </KSettingsSection>
      ) : null}

      {manage && view.found.length > 0 ? (
        <KSettingsSection
          id="found"
          title="Found on this computer"
          state={` · ${view.found.length}`}
          lead="MCP servers your other apps use. Adding one copies its settings, and any secrets it has, into this project."
        >
          <SettingsSectionForm
            form={{
              id: "tools-import",
              proof: "tools-change",
              action: "/settings/tools/change",
              hidden: { ...base, action: "import" },
              save: { label: `Add selected${to}`, variant: "tinted" },
              confirm: `Add tools found on this computer${to}`,
              fields: [],
            }}
          >
            <fieldset className="k-sopts">
              <legend className="k-sr">Found on this computer</legend>
              {view.found.map((one) => (
                <label key={one.spec.name} className="k-sopt">
                  <input type="checkbox" name="import" value={one.spec.name} />
                  <span>
                    <b>{one.spec.name}</b>
                    <span>
                      {one.source} · <KCode>{toolCmdLine(one.spec)}</KCode>
                      {one.spec.secrets.length === 0 ? "" : ` · brings ${one.spec.secrets.map((s) => s.name).join(", ")}`}
                    </span>
                  </span>
                </label>
              ))}
            </fieldset>
          </SettingsSectionForm>
        </KSettingsSection>
      ) : null}
    </KSettingsShell>
  );
}

const RECOVERY_DELETE_MSG = "Project deletion is on hold after recovery. Earlier check execution is unverified.";
const PROJECT_SCOPED = "Tasks scoped from now on use this; tasks already approved keep what they were approved with.";
const FLEXIBLE_MEANS =
  "Flexible: people here can start interactive agent threads right away, without a plan approved first. A thread's changes reach the project only when you Ship them and the project's checks pass.";
const FLEX_LEVEL_WORDS: Record<string, string> = { supervised: "Supervised", auto: "Auto", full: "Full access" };
const FLEX_LEVELS = ["supervised", "auto", "full"] as const;
const CHECK_ACCESS_WARN: Readonly<Record<Exclude<CheckAccess, "sandboxed">, string>> = {
  "sign-ins":
    "This project's checks can read your Claude, Codex and GitHub sign-ins, even where the project hides your home folder's files from builds. Its tests could use or send those credentials anywhere its network setting allows. Only choose this for projects you trust.",
  unsandboxed:
    "This project's checks get your full access to this machine and to Toolroll itself, including its database and every sign-in. Only for a project whose checks must create sandboxes themselves, such as Toolroll's own.",
};

function holdingsWordsView(held: ProjectHoldings & { branches?: number }): string {
  const pl = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
  const parts = [
    pl(held.tasks, "task"),
    ...(held.versions > 0 ? [pl(held.versions, "version")] : []),
    pl(held.runs, "run"),
    ...(held.evidence > 0 ? [pl(held.evidence, "evidence file")] : []),
    ...(held.checkouts > 0 ? [pl(held.checkouts, "checkout")] : []),
    ...(held.branches ? [pl(held.branches, "branch", "branches")] : []),
    ...(held.chats > 0 ? [pl(held.chats, "chat")] : []),
    ...(held.flows > 0 ? [`${pl(held.flows, "flow")} with ${pl(held.cards, "card")}`] : []),
    ...(held.subagents > 0 ? [pl(held.subagents, "subagent")] : []),
    ...(held.budgets > 0 ? [pl(held.budgets, "budget")] : []),
    ...(held.settings > 0 ? [pl(held.settings, "setting")] : []),
    ...(held.roadmapItems > 0 ? [pl(held.roadmapItems, "Roadmap item")] : []),
    ...(held.roadmapEvents > 0 ? [pl(held.roadmapEvents, "Roadmap event")] : []),
    ...(held.roadmapViews > 0 ? [pl(held.roadmapViews, "Roadmap view")] : []),
    ...(held.roadmapBoards > 0 ? [pl(held.roadmapBoards, "Roadmap board")] : []),
    ...(held.roadmapSchemas > 0 ? [pl(held.roadmapSchemas, "Roadmap schema")] : []),
  ];
  return parts.join(", ");
}

export function ProjectSettingsPageView({
  mode = "main",
  deleteProblem = null,
  view,
  projects,
  networkRequest,
  canRemove,
  advancedOn = true,
  sandboxEngineWords = "Anthropic's sandbox-runtime",
  fallbackLines = [],
  flexibleSummary = null,
  missingSignInHosts = [],
  said,
  problem,
}: {
  mode?: "main" | "delete-confirm" | undefined;
  deleteProblem?: string | null | undefined;
  view: ProjectSettingsView;
  projects: readonly SettingsProjectChoice[];
  networkRequest: NetworkRequestData | null;
  canRemove: boolean;
  advancedOn?: boolean | undefined;
  sandboxEngineWords?: string | undefined;
  fallbackLines?: readonly string[] | undefined;
  flexibleSummary?: { termsLines: readonly string[]; lapseWords: string | null } | null | undefined;
  missingSignInHosts?: readonly string[] | undefined;
  said: string | null;
  problem: string | null;
}): React.ReactElement {
  const fastActs = useContext(FastOwnerActsContext);
  if (mode === "delete-confirm") {
    const h = view.holdings;
    const count = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
    const roadmapParts = [
      ...(h.roadmapItems > 0 ? [count(h.roadmapItems, "item")] : []),
      ...(h.roadmapEvents > 0 ? [count(h.roadmapEvents, "event")] : []),
      ...(h.roadmapViews > 0 ? [count(h.roadmapViews, "view")] : []),
      ...(h.roadmapBoards > 0 ? [count(h.roadmapBoards, "board")] : []),
      ...(h.roadmapSchemas > 0 ? [count(h.roadmapSchemas, "schema")] : []),
    ];
    const items = [
      `${count(h.tasks, "task")}${h.versions > 0 ? ` and ${count(h.versions, "version")}` : ""}, with ${count(h.runs, "run")} and their evidence`,
      "The checkouts and branches Toolroll made",
      ...(h.chats > 0 ? [count(h.chats, "chat")] : []),
      ...(h.flows > 0 ? [`${count(h.flows, "flow")} and ${count(h.cards, "card")}`] : []),
      ...(h.subagents > 0 ? [count(h.subagents, "subagent")] : []),
      ...(roadmapParts.length > 0 ? [`Roadmap data: ${roadmapParts.join(", ")}`] : []),
      "Its budgets, settings and knowledge",
    ];
    return (
      <KSettingsShell group="projects" title={view.name} lead={view.repo} sub back={`/settings/project?repo=${encodeURIComponent(view.repo)}`}>
        <h2 className="k-same">Delete {view.name}?</h2>
        {deleteProblem !== null ? <KNotice>{deleteProblem}</KNotice> : null}
        <KSettingsSection id="delete" title="This removes">
          <ul className="k-note">
            {items.map((item, idx) => (
              <li key={idx}>{item}</li>
            ))}
          </ul>
          <KNote>
            The repository at <KCode>{view.repo}</KCode> and its own branches stay. The ledger keeps its history. There's no undo.
          </KNote>
          <SettingsSectionForm
            form={{
              id: "delete-form",
              proof: "project-delete",
              action: "/settings/project/delete",
              native: true,
              hidden: { repo: view.repo, name: view.name, step: "delete" },
              save: { label: "Delete project", variant: "danger" },
              confirm: `Delete ${view.name}`,
              fields: [],
            }}
          >
            <KActs>
              <KLinkButton sm variant="ghost" href={`/settings/project?repo=${encodeURIComponent(view.repo)}`} label="Cancel" />
            </KActs>
          </SettingsSectionForm>
        </KSettingsSection>
      </KSettingsShell>
    );
  }

  const recoveryShownBelow = view.canDelete && view.running.includes(RECOVERY_DELETE_MSG) && problem === RECOVERY_DELETE_MSG;

  const netSetting =
    view.network?.setting ??
    (networkRequest
      ? { mode: networkRequest.mode as "allowlist" | "open", loopback: networkRequest.loopback as "proxy-only" | "any", hosts: [...networkRequest.hosts] }
      : null);
  const netCanChange = view.network?.canChange ?? networkRequest?.canChange ?? false;
  const netPending =
    view.network?.requests?.map((one) => ({
      id: one.id,
      repo: one.repo,
      requester: one.requester,
      why: one.why,
      digest: one.digest,
      words: one.words,
      termsJson: JSON.stringify({ id: one.id, repo: one.repo, change: one.change, before: one.before, after: one.after, digest: one.digest, words: one.words }),
    })) ??
    networkRequest?.pending ??
    [];

  const checkAccess = view.checkAccess;
  const checkAccessNames: Record<CheckAccess, string> = {
    sandboxed: "Sandboxed",
    "sign-ins": "Sandboxed, with model and GitHub sign-ins",
    unsandboxed: "Not sandboxed",
  };
  const checkAccessMeaning: Record<CheckAccess, string | null> = {
    sandboxed: null,
    "sign-ins": "Checks can read your Claude, Codex and GitHub sign-ins.",
    unsandboxed: "Checks run with your full access to this machine and to Toolroll.",
  };

  const renderCheckAccess = () => {
    if (!checkAccess) return null;
    const saved = checkAccess.setting;
    const unavailable = checkAccess.signInsUnavailable ?? null;
    const setting: CheckAccess = unavailable !== null && saved === "sign-ins" ? "sandboxed" : saved;
    const missing = missingSignInHosts;
    const unconfinedHere = checkAccess.unconfinedHere === true;
    const shown: CheckAccess = unconfinedHere ? "unsandboxed" : setting;
    const openNet = netSetting?.mode === "open";
    const renderOpt = (value: CheckAccess, detail: string, warning: string | null) => {
      const allowed = (value === setting || checkAccess.canWiden || value === "sandboxed") && !(value === "sign-ins" && unavailable !== null);
      return (
        <label key={value} className="k-opt">
          <input type="radio" name="level" value={value} defaultChecked={setting === value} disabled={!allowed} />
          <span>
            <b>{checkAccessNames[value]}</b>
            <span>{detail}</span>
            {warning !== null ? <span data-check-access-warning={value}>{warning}</span> : null}
          </span>
        </label>
      );
    };
    return (
      <KSettingsSection
        id="check-access"
        title="Check access"
        state={` · ${checkAccessNames[shown]}`}
        lead={unconfinedHere ? undefined : (checkAccessMeaning[setting] ?? undefined)}
      >
        {unconfinedHere ? (
          <>
            {saved !== "unsandboxed" ? (
              <p className="k-note" data-saved-level="">
                Saved as {checkAccessNames[saved]}.
              </p>
            ) : null}
            <p className="k-note" data-unconfined-here="">
              This machine can't sandbox checks, so they run without a sandbox whatever is chosen here.
            </p>
          </>
        ) : (
          <>
            {setting !== saved ? (
              <p className="k-note" data-sign-ins-unavailable="">
                Saved with model and GitHub sign-ins, but checks run sandboxed: sign-ins can't be shared with checks safely yet.
              </p>
            ) : null}
            {missing.length > 0 ? (
              <>
                <p className="k-note" data-sign-in-hosts="">
                  {missing.length} sign-in {missing.length === 1 ? "host isn't" : "hosts aren't"} allowed yet ·{" "}
                  <a className="k-link" href="#network">
                    Add them
                  </a>
                </p>
                <KDisclose summary="Show hosts">
                  <p className="k-note k-mono">{missing.join(", ")}</p>
                </KDisclose>
              </>
            ) : null}
          </>
        )}
        {checkAccess.changed !== null ? (
          <KNote>
            Changed by {checkAccess.changed.by},{" "}
            {new Date(checkAccess.changed.at).toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" })}
          </KNote>
        ) : null}
        {checkAccess.canNarrow || checkAccess.canWiden ? (
          <KDisclose summary="Change">
            <SettingsSectionForm
              form={{
                id: "check-access-form",
                proof: checkAccess.canWiden ? "project-check-access-widen" : "project-check-access",
                action: "/settings/project/check-access",
                gate: true,
                hidden: { repo: view.repo },
                fields: [],
              }}
            >
              <KFormRow label="How far checks reach" variant="wide">
                <fieldset className="k-radios">
                  <legend className="k-sr">Check access</legend>
                  {renderOpt(
                    "sandboxed",
                    "Reads your home folder, as in Anthropic's sandbox runtime, except the folders this project hides (Home folder, above). Never Toolroll's folders or other tasks' work.",
                    null,
                  )}
                  {unavailable !== null
                    ? renderOpt("sign-ins", unavailable, null)
                    : renderOpt(
                        "sign-ins",
                        `Also reads the files your Claude, Codex and GitHub sign-ins are kept in, on this project's network (${openNet ? "any host" : netSetting === null || netSetting.hosts.length === 0 ? "registries only" : `registries and ${netSetting.hosts.length} ${netSetting.hosts.length === 1 ? "host" : "hosts"}`}).`,
                        CHECK_ACCESS_WARN["sign-ins"],
                      )}
                  {renderOpt("unsandboxed", "For projects whose checks create sandboxes themselves, such as Toolroll's own.", CHECK_ACCESS_WARN.unsandboxed)}
                </fieldset>
              </KFormRow>
              {openNet && unavailable === null ? (
                <label className="k-opt">
                  <input type="checkbox" name="confirm-open" value="yes" />
                  <span>
                    <b>The network is open</b>
                    <span>With sign-ins, checks could send them to any host.</span>
                  </span>
                </label>
              ) : null}
              <KNote>
                {checkAccess.canWiden ? "" : "Only an instance operator can widen this. "}
                Flow script steps always run sandboxed. Tasks already approved keep their level.
              </KNote>
            </SettingsSectionForm>
          </KDisclose>
        ) : null}
      </KSettingsSection>
    );
  };

  const renderFlexible = () => {
    const flex = view.flexible;
    if (!flex) return null;
    const standing = flex.standing;
    const terms = standing.state === "on" ? standing.terms : "terms" in flex.proposal ? flex.proposal.terms : null;
    const termsList =
      (flexibleSummary?.termsLines ?? []).length > 0 ? (
        <ul className="k-note">
          {flexibleSummary!.termsLines.map((line, idx) => (
            <li key={idx}>{line}</li>
          ))}
        </ul>
      ) : null;
    const enableForm = (label: string) =>
      "problem" in flex.proposal ? (
        <KNote>{flex.proposal.problem}</KNote>
      ) : (
        <SettingsSectionForm
          form={{
            id: "flexible-on",
            proof: "project-flexible",
            action: "/settings/project/flexible",
            native: true,
            hidden: { repo: view.repo, action: "enable", digest: flex.proposal.digest },
            save: { label },
            confirm: "Turn on Flexible",
            fields: [],
          }}
        >
          {termsList}
          <KNote>Turning this on asks for your password, every time.</KNote>
        </SettingsSectionForm>
      );
    const lowerAndOff = (maxLevel: string | null) => {
      const below = maxLevel === null ? [] : FLEX_LEVELS.slice(0, FLEX_LEVELS.indexOf(maxLevel as (typeof FLEX_LEVELS)[number]));
      return (
        <>
          {below.length > 0 ? (
            <HiddenPostForm action="/settings/project/flexible" hiddenFields={{ repo: view.repo, action: "lower" }}>
              <KFormRow label="Highest level" variant="inline">
                <KSelect
                  id="flexible-max"
                  name="max"
                  sm
                  defaultValue={below[below.length - 1]!}
                  items={below.map((l) => [l, FLEX_LEVEL_WORDS[l] ?? l] as const)}
                />
              </KFormRow>
              <KActs>
                <KButton sm type="submit" label="Lower" />
              </KActs>
            </HiddenPostForm>
          ) : null}
          <PostButton action="/settings/project/flexible" fields={{ repo: view.repo, action: "off" }} label="Turn off Flexible" acts />
        </>
      );
    };

    if (standing.state === "secure") {
      return (
        <KSettingsSection id="flexible" title="How work starts" state=" · Secure" lead={`Work is planned and approved before it starts. ${FLEXIBLE_MEANS}`}>
          {flex.canChange ? (
            <KDisclose summary="Turn on Flexible">{enableForm("Turn on Flexible")}</KDisclose>
          ) : (
            <KNote>An approver for this project can change this.</KNote>
          )}
        </KSettingsSection>
      );
    }
    if (standing.state === "unreadable") {
      return (
        <KSettingsSection id="flexible" title="How work starts" state=" · Unavailable">
          <KNotice>This project's Flexible terms can't be read, so they allow nothing.</KNotice>
          {flex.canChange ? lowerAndOff(null) : <KNote>An approver for this project can change this.</KNote>}
        </KSettingsSection>
      );
    }
    if (standing.state === "lapsed") {
      return (
        <KSettingsSection id="flexible" title="How work starts" state=" · Flexible terms ended">
          <KNotice>{`${flexibleSummary?.lapseWords ?? "Flexible terms ended."} No new Flexible threads start.`}</KNotice>
          {flex.canChange ? (
            <>
              <KDisclose summary="Turn on again">{enableForm("Turn on again")}</KDisclose>
              {lowerAndOff(null)}
            </>
          ) : (
            <KNote>An approver for this project can change this.</KNote>
          )}
        </KSettingsSection>
      );
    }
    return (
      <KSettingsSection
        id="flexible"
        title="How work starts"
        state={` · Flexible, up to ${FLEX_LEVEL_WORDS[standing.terms.max] ?? standing.terms.max}`}
        lead={`${FLEXIBLE_MEANS} Threads start at ${FLEX_LEVEL_WORDS[standing.terms.default] ?? standing.terms.default}. Turned on by ${standing.signedBy}.`}
      >
        <KDisclose summary="Terms">{termsList}</KDisclose>
        {flex.canChange ? lowerAndOff(terms?.max ?? null) : <KNote>An approver for this project can change this.</KNote>}
      </KSettingsSection>
    );
  };

  return (
    <KSettingsShell group="projects" title={view.name} lead={view.repo} sub back="/settings/projects">
      <SettingsAnswer said={said} problem={recoveryShownBelow ? null : problem} />
      <SettingsProjectPicker action="/settings/project" projects={projects} chosen={view.repo} />

      <KSettingsSection id="project" title={view.name} lead={<KCode>{view.repo}</KCode>}>
        <KNote>Toolroll holds {holdingsWordsView(view.holdings)} for this project.</KNote>
        <KFormRow
          label="Recorded remote"
          hint={view.remoteUrl ? null : "None. Landed work waits for your review."}
          variant={view.remoteUrl ? "wide" : "inline"}
        >
          {view.remoteUrl ? <KCode>{view.remoteUrl}</KCode> : null}
        </KFormRow>
        <KDisclose summary="Change remote">
          <KNote>An owner or instance operator can run:</KNote>
          <code className="k-codeline">toolroll repos add &lt;project&gt; --remote &lt;url&gt;</code>
        </KDisclose>
      </KSettingsSection>

      {renderFlexible()}

      {view.leadPlans ? (
        <KSettingsSection id="lead-plans" title="Build plans">
          {!view.leadPlans.fastMode ? (
            <KFormRow label="The lead approves build plans" hint="Only in Fast mode." variant="inline">
              <KSwitch label="The lead approves build plans" on={false} onChange={() => {}} words={["On", "Off"]} disabled />
            </KFormRow>
          ) : !view.leadPlans.canChange ? (
            <KFormRow label="The lead approves build plans" hint="An approver for this project can change this." variant="inline">
              <KSwitch label="The lead approves build plans" on={view.leadPlans.enabled} onChange={() => {}} words={["On", "Off"]} disabled />
            </KFormRow>
          ) : view.leadPlans.enabled ? (
            <HiddenPostForm action="/settings/project/lead-plans" id="lead-plans-form" hiddenFields={{ repo: view.repo, action: "off" }}>
              <KFormRow
                label="The lead approves build plans"
                hint="Routine build plans start automatically. Releases, protected paths, and two-person rules still wait."
                variant="inline"
              >
                <KSwitch
                  label="The lead approves build plans"
                  on={true}
                  onChange={() => (document.getElementById("lead-plans-form") as HTMLFormElement | null)?.requestSubmit()}
                />
              </KFormRow>
            </HiddenPostForm>
          ) : (
            <SettingsSectionForm
              form={{
                id: "lead-plans-form",
                proof: "project-lead-plans",
                action: "/settings/project/lead-plans",
                hidden: { repo: view.repo, action: "on" },
                save: null,
                confirm: "Let the lead approve build plans",
                fields: [],
              }}
            >
              <KFormRow label="The lead approves build plans" hint="Build plans wait for your approval." variant="inline">
                <KSwitch
                  label="The lead approves build plans"
                  on={false}
                  onChange={() => (document.getElementById("lead-plans-form") as HTMLFormElement | null)?.requestSubmit()}
                />
              </KFormRow>
            </SettingsSectionForm>
          )}
        </KSettingsSection>
      ) : null}

      {view.builds ? (
        <KSettingsSection id="builds-at-once" title="Builds at once" state={!view.builds.canChange ? ` · Up to ${view.builds.setting}` : undefined}>
          {view.builds.canChange ? (
            <HiddenPostForm action="/settings/project/concurrency" hiddenFields={{ repo: view.repo }}>
              <KFormRow
                label="Builds at once"
                hint={`${view.builds.building} building now.${view.builds.capacity !== null && view.builds.capacity < view.builds.setting ? ` Its builder runs ${view.builds.capacity} at once, so ${view.builds.capacity} for now.` : ""}`}
                variant="inline"
              >
                <KInput
                  id="builds-at-once-n"
                  name="concurrency"
                  type="number"
                  defaultValue={String(view.builds.setting)}
                  min={1}
                  max={64}
                  step="1"
                  inputMode="numeric"
                  aria-label="Builds at once"
                />
                <KButton sm type="submit" label="Save" />
              </KFormRow>
            </HiddenPostForm>
          ) : (
            <KNote>
              {view.builds.building} building now.
              {view.builds.capacity !== null && view.builds.capacity < view.builds.setting
                ? ` Its builder runs ${view.builds.capacity} at once, so ${view.builds.capacity} for now.`
                : ""}
            </KNote>
          )}
        </KSettingsSection>
      ) : null}

      {view.access ? (
        <KSettingsSection
          id="build-access"
          title="Build access"
          lead={
            "problem" in view.access
              ? undefined
              : (() => {
                  const loading = view.access.tools.filter((t) => t.loads);
                  if (loading.length === 0) return "Builds work in their task's folder, with no extra tools.";
                  return (
                    <>
                      Builds work in their task's folder, with {loading.length === 1 ? "one tool" : `${loading.length} tools`}:{" "}
                      {loading.map((t, i) => (
                        <React.Fragment key={t.name}>
                          {i > 0 ? ", " : null}
                          <KCode>{t.name}</KCode>
                        </React.Fragment>
                      ))}
                      .
                    </>
                  );
                })()
          }
        >
          {"problem" in view.access ? <KNotice>{view.access.problem}</KNotice> : null}
          <KDisclose summary="Details">
            <ul className="k-note">
              <li>Your other projects, keys and sign-in files are out of reach.</li>
              <li>Your own Claude and Codex hooks, plugins and MCP servers don't load.</li>
              <li>Builds sign in with your existing Claude or Codex login.</li>
              {"tools" in view.access
                ? view.access.tools.map((t) => (
                    <li key={t.name}>
                      <KCode>{t.name}</KCode> · {t.words}
                    </li>
                  ))
                : null}
            </ul>
          </KDisclose>
          <KActs>
            <KLinkButton sm href={`/settings/tools?repo=${encodeURIComponent(view.repo)}`} label="Manage tools" />
          </KActs>
        </KSettingsSection>
      ) : null}

      {netSetting ? (
        <KSettingsSection
          id="network"
          title="Network"
          state={netSetting.mode === "open" ? " · Open" : undefined}
          lead={
            netSetting.mode === "open" ? (
              "Builds may reach any host."
            ) : (
              <>
                Builds reach their agent's provider and the package registries this project uses
                {netSetting.hosts.length > 0 ? (
                  <>
                    , and <KCode>{netSetting.hosts.join(", ")}</KCode>
                  </>
                ) : null}
                . Everything else is refused.
              </>
            )
          }
        >
          {netCanChange && netPending.length > 0
            ? netPending.map((req) => (
                <div key={req.id} data-agent-request={req.id} data-agent-request-digest={req.digest} data-agent-request-terms={req.termsJson}>
                  <p className="k-note">
                    <b>{req.requester} asks:</b> {req.words.join(" · ")}
                  </p>
                  {req.why !== "" ? <KNote>Why: {req.why}</KNote> : null}
                  <SettingsSectionForm
                    form={{
                      id: `network-request-${req.id}`,
                      proof: "project-network",
                      action: "/settings/project/network",
                      hidden: { repo: req.repo, request: req.id, digest: req.digest },
                      save: { label: "Approve" },
                      fields: [],
                    }}
                  />
                </div>
              ))
            : null}
          <KNote>
            {netSetting.loopback === "any"
              ? "On a Mac, builds may reach this Mac's local services: test servers, and anything else listening here."
              : "On a Mac, builds reach no local services. A project whose tests start a local server needs them on."}
          </KNote>
          <KNote>
            Codex's own command sandbox runs offline unless the network is Open with Full access; use Worktree setup to install dependencies before a Codex
            build starts.
          </KNote>
          {netCanChange ? (
            <KDisclose summary="Change">
              <SettingsSectionForm
                form={{
                  id: "network-form",
                  proof: "project-network",
                  action: "/settings/project/network",
                  gate: true,
                  hidden: { repo: view.repo },
                  fields: [],
                }}
              >
                <KFormRow
                  label="This Mac's local services"
                  hint="Local test servers work, and so does anything else listening on this Mac (a local database, a dev proxy). Linux builds always have local services of their own."
                  variant="inline"
                >
                  <KSwitchInput
                    id="network-local"
                    name="local"
                    label="Allowed"
                    defaultChecked={netSetting.loopback === "any"}
                    value="any"
                    aria-label="Builds may reach this Mac's local services"
                  />
                </KFormRow>
                <KFormRow label="Other hosts builds may reach" hint="One per line." variant="top">
                  <KTextarea
                    id="network-hosts"
                    name="hosts"
                    defaultValue={netSetting.hosts.join("\n")}
                    rows={3}
                    autoComplete="off"
                    autoCapitalize="off"
                    spellCheck={false}
                    placeholder={"api.stripe.com\n*.example.com"}
                    aria-label="Other hosts builds may reach"
                  />
                </KFormRow>
                <KFormRow label="Open" hint="Builds may reach any host." variant="inline">
                  <KSwitchInput
                    id="network-open"
                    name="mode"
                    label="Open"
                    defaultChecked={netSetting.mode === "open"}
                    value="open"
                    aria-label="Open: builds may reach any host"
                  />
                </KFormRow>
                <KNote>Idle tasks in this project then wait for your Approve to use the change; a running task keeps its network.</KNote>
              </SettingsSectionForm>
            </KDisclose>
          ) : (
            <KNote>An approver for this project can change this.</KNote>
          )}
        </KSettingsSection>
      ) : null}

      {view.fallback && (advancedOn || view.fallback.setting !== null) ? (
        <KSettingsSection
          id="fallback"
          title="Fallback agents"
          state={view.fallback.setting === null ? undefined : ` · ${view.fallback.setting.entries.length}`}
          lead={
            view.fallback.setting === null
              ? "When an agent runs out of its plan, the task stops."
              : "When an agent runs out of its plan, the work moves to the next agent here."
          }
        >
          {fallbackLines.map((line, idx) => (
            <KNote key={idx}>{line}</KNote>
          ))}
          {view.fallback.canChange ? (
            <KDisclose summary="Change">
              <SettingsSectionForm
                form={{
                  id: "fallback-form",
                  // Fast mode covers the agents; turning paid fallback on still asks for the password, only when ticked.
                  ...(fastActs.has("project-fallback") && view.fallback.setting?.paidGrant == null
                    ? { proof: "project-fallback-paid", proofWhen: ["paid", "on"] as const }
                    : { proof: "project-fallback" }),
                  action: "/settings/project/fallback",
                  gate: true,
                  hidden: { repo: view.repo },
                  fields: [],
                }}
              >
                <KFormRow label="Agents, in order" hint="One per line: provider:model:plan or provider:model:api-key. Empty turns this off." variant="top">
                  <KTextarea
                    id="fallback-agents"
                    name="agents"
                    defaultValue={
                      view.fallback.setting === null
                        ? ""
                        : view.fallback.setting.entries
                            .map((one) => `${one.provider}:${one.model}:${one.authMode === "subscription" ? "plan" : "api-key"}`)
                            .join("\n")
                    }
                    rows={3}
                    autoComplete="off"
                    autoCapitalize="off"
                    spellCheck={false}
                    placeholder="codex:gpt-5.6:plan"
                    aria-label="Fallback agents, in order"
                  />
                </KFormRow>
                <KFormRow label="Paid fallback" hint="An agent on an API key spends money. It runs only while this is on." variant="inline">
                  <KSwitchInput
                    id="fallback-paid"
                    name="paid"
                    label="Allowed"
                    defaultChecked={view.fallback.setting?.paidGrant != null}
                    value="on"
                    aria-label="Allow paid fallback agents to spend"
                  />
                </KFormRow>
                <KNote>Tasks scoped from now on use this; tasks already approved keep the chain they were approved with.</KNote>
              </SettingsSectionForm>
            </KDisclose>
          ) : (
            <KNote>An approver for this project can change this.</KNote>
          )}
        </KSettingsSection>
      ) : null}

      {view.writes ? (
        <KSettingsSection
          id="writes"
          title="Where builds write"
          state={view.writes.setting === "workspace" ? " · Only their workspace" : " · Anywhere"}
          lead={
            view.writes.setting === "workspace"
              ? "Builds write only their own checkout, its caches and its temp folder. Your shell profile, login items, agent settings and the repository's Git config and hooks stay as they are."
              : "Builds may write anywhere outside Toolroll's own folders, your credentials and other projects."
          }
        >
          {view.writes.canChange ? (
            <KDisclose summary="Change">
              <SettingsSectionForm
                form={{
                  id: "writes-form",
                  proof: "project-writes",
                  action: "/settings/project/writes",
                  gate: true,
                  hidden: { repo: view.repo },
                  fields: [
                    {
                      kind: "radios",
                      name: "writes",
                      legend: "Where builds write",
                      current: view.writes.setting,
                      layout: "wide",
                      items: [
                        {
                          value: "workspace",
                          label: "Only their workspace (recommended)",
                          text: "The checkout and its Git data, the project's own package caches, the build's temp folder, and what its agent needs to keep its session.",
                        },
                        {
                          value: "anywhere",
                          label: "Anywhere outside Toolroll's fenced folders",
                          text: "For a project whose tools must write elsewhere in your home folder or the shared temp folder. Credentials, Toolroll's own folders and other projects stay fenced.",
                        },
                      ],
                    },
                  ],
                }}
              >
                <KNote>{PROJECT_SCOPED}</KNote>
              </SettingsSectionForm>
            </KDisclose>
          ) : (
            <KNote>An approver for this project can change this.</KNote>
          )}
        </KSettingsSection>
      ) : null}

      {view.sandbox ? (
        <KSettingsSection
          id="sandbox"
          title="Home folder"
          lead={
            view.sandbox.setting.readDeny.length === 0
              ? "Builds and checks can read your home folder, as in Anthropic's sandbox runtime. Toolroll's own folders stay out of reach; other tasks' work is read, never written."
              : `Builds and checks can read your home folder except ${view.sandbox.setting.readDeny.length === 1 ? view.sandbox.setting.readDeny[0]! : `${view.sandbox.setting.readDeny.length} paths`}.`
          }
        >
          {view.sandbox.setting.machLookup.length > 0 ? (
            <KNote>
              {view.sandbox.setting.machLookup.length} macOS{" "}{view.sandbox.setting.machLookup.length === 1 ? "service" : "services"} allowed
            </KNote>
          ) : null}
          <p className="k-note" data-sandbox-engine="">
            Builds, checks and flows run in {sandboxEngineWords}.
          </p>
          {view.sandbox.canChange ? (
            <KDisclose summary="Change">
              <SettingsSectionForm
                form={{
                  id: "sandbox-form",
                  proof: "project-sandbox",
                  action: "/settings/project/sandbox",
                  gate: true,
                  hidden: { repo: view.repo },
                  fields: [],
                }}
              >
                <KFormRow label="Paths builds can't read" hint="One per line: ~/… or a full path." variant="top">
                  <KTextarea
                    id="sandbox-read-deny"
                    name="read-deny"
                    defaultValue={view.sandbox.setting.readDeny.join("\n")}
                    rows={4}
                    placeholder={"~/.ssh\n~/.aws"}
                    aria-label="Paths builds can't read"
                  />
                </KFormRow>
                <KDisclose summary="Advanced">
                  <KFormRow label="macOS services builds may also use" variant="top">
                    <KTextarea
                      id="sandbox-mach"
                      name="mach"
                      defaultValue={view.sandbox.setting.machLookup.join("\n")}
                      rows={2}
                      aria-label="macOS services builds may also use"
                    />
                  </KFormRow>
                </KDisclose>
                <KNote>{PROJECT_SCOPED}</KNote>
              </SettingsSectionForm>
            </KDisclose>
          ) : (
            <KNote>An approver for this project can change this.</KNote>
          )}
        </KSettingsSection>
      ) : null}

      {view.canCapture && <CanvasCaptureSection key={view.repo} repo={view.repo} href={view.canvasHref ?? null} />}

      {renderCheckAccess()}

      {view.liveView && (advancedOn || view.liveView.commands) ? (
        <KSettingsSection
          id="live-view"
          title="Live view"
          state={
            <span data-live-view-setting={view.liveView.commands ? "commands" : "base"}>
              {" · "}
              {view.liveView.commands ? "Commands shown" : "Commands hidden"}
            </span>
          }
          lead={
            view.liveView.commands
              ? "Commands and their output show in the live view of this project's agents. Secrets are hidden where they're recognised, which isn't guaranteed."
              : "Commands are hidden in the live view. You see which files an agent reads and edits, but not the commands it runs or their output."
          }
        >
          {!view.liveView.canChange ? (
            <KNote>An approver for this project can change this.</KNote>
          ) : view.liveView.commands ? (
            <HiddenPostForm action="/settings/project/live-view" hiddenFields={{ repo: view.repo, act: "off" }}>
              <KNote>From the next run.</KNote>
              <KActs>
                <KButton sm type="submit" label="Hide commands" />
              </KActs>
            </HiddenPostForm>
          ) : (
            <SettingsSectionForm
              form={{
                id: "live-view-form",
                proof: "project-live-view",
                action: "/settings/project/live-view",
                hidden: { repo: view.repo, act: "on", nonce: view.liveView.nonce ?? "" },
                save: { label: "Show commands", variant: "tinted" },
                confirm: "Show this project's commands in the live view",
                fields: [],
              }}
            >
              <KNote>
                Output can include secrets the filter misses. Turn this on only where you're happy for anyone who can see this project to read it. From the next
                run.
              </KNote>
            </SettingsSectionForm>
          )}
        </KSettingsSection>
      ) : null}

      {view.codeMap ? (
        <KSettingsSection
          id="code-map"
          title="Code map"
          lead={view.codeMap.on ? "Toolroll makes a map of main and gives it to builds." : "Off. No new maps are made, and builds get none."}
        >
          <p>
            <a className="k-link" href={view.codeMap.href}>
              Open code map
            </a>
          </p>
          <PostButton action="/settings/project/code-map" fields={{ repo: view.repo, on: view.codeMap.on ? "0" : "1" }} label={view.codeMap.on ? "Turn off" : "Turn on"} acts />
        </KSettingsSection>
      ) : null}

      {view.canDelete || canRemove ? (
        <KSettingsSection id="remove" title="Remove or delete">
          <KFormRow label="Remove from Toolroll" hint="Its tasks and results stay saved. Add it again to bring it back." variant="inline">
            <PostButton action="/projects/remove" fields={{ repo: view.repo }} label="Remove from Toolroll" />
          </KFormRow>
          {view.canDelete ? (
            <KDisclose summary="Delete project" open={Boolean(problem)}>
              {view.running.includes(RECOVERY_DELETE_MSG) ? (
                <KNotice>{RECOVERY_DELETE_MSG}</KNotice>
              ) : view.running.length > 0 ? (
                <KNotice>{`Its work is running: ${view.running.join(", ")}. Stop it before deleting the project.`}</KNotice>
              ) : (
                <>
                  <KNote>Removes everything Toolroll holds for {view.name}. The repository and its own branches stay. There's no undo.</KNote>
                  <HiddenPostForm action="/settings/project/delete" hiddenFields={{ repo: view.repo }}>
                    <KFormRow label={`Type ${view.name} to continue`}>
                      <KInput
                        id="delete-name"
                        name="name"
                        autoComplete="off"
                        autoCapitalize="off"
                        spellCheck={false}
                        required
                        aria-label={`Type ${view.name} to continue`}
                      />
                    </KFormRow>
                    <KActs>
                      <KButton sm variant="danger" type="submit" label="Continue" />
                    </KActs>
                  </HiddenPostForm>
                </>
              )}
            </KDisclose>
          ) : null}
        </KSettingsSection>
      ) : (
        <KNote>An instance operator can remove or delete a project.</KNote>
      )}
    </KSettingsShell>
  );
}

export function ProjectPickerPageView({
  title,
  lead,
  action,
  projects,
}: {
  title: string;
  lead: string;
  action: string;
  projects: readonly SettingsProjectChoice[];
}): React.ReactElement {
  return (
    <KSettingsShell group="projects" title={title} lead={lead} sub>
      <KSettingsSection id="choose-project" title="Choose a project">
        <SettingsProjectPicker action={action} projects={projects} chosen="" evenOne />
      </KSettingsSection>
    </KSettingsShell>
  );
}

/** A project's separation of duties (approval-policy.ts): who may approve, and what is protected. The page's answer
 * (?said= / ?problem=) is said beside its Save. */
function ApprovalRulesSection({ rules: view, said, problem }: { rules: ApprovalRulesView; said: string | null; problem: string | null }): React.ReactElement {
  const changed = view.rules.updatedBy === null ? "" : ` · changed by ${view.rules.updatedBy} on ${(view.rules.updatedAt ?? "").slice(0, 10)}`;
  if (!view.canChange) {
    return <KSettingsSection id="rules" title={`Approval rules · ${view.name}`} state={changed}><KNote>{view.summary}</KNote><KNote>An instance operator sets these.</KNote></KSettingsSection>;
  }
  const protect = view.rules.protectProject ? "project" : view.rules.protectedPaths.length > 0 ? "paths" : "none";
  return (
    <KSettingsSection id="rules" title={`Approval rules · ${view.name}`} state={changed} lead={view.summary}>
      <SettingsSectionForm form={{ id: "rules-form", proof: "approval", action: "/settings/approval", gate: true, hidden: { repo: view.repo }, confirm: "Change approval rules", said, problem, fields: [] }}>
        <KFormRow label="Someone other than the requester" hint="The person who filed a task, or asked for a revision, can’t approve it. Operating modes stop approving their signer’s own filings here." variant="inline">
          <KSwitchInput id="rules-not-requester" name="not_requester" label="Required" defaultChecked={view.rules.notRequester} value="1" aria-label="Someone other than the requester" />
        </KFormRow>
        <KFormRow label="Protected work" hint="Changes here always wait for two people, never a subagent or an operating mode." variant="wide">
          <SettingsRadios name="protect" legend="Protected work" initial={protect} items={[
            { value: "none", label: "Nothing protected", text: "One approval is enough." },
            { value: "project", label: "The whole project", text: "Every task needs two different people to approve the same scope." },
            { value: "paths", label: "Only these paths", text: "Tasks that touch them, or don’t say what they touch, need two people." },
          ]} />
        </KFormRow>
        <KFormRow label="Protected paths" hint="One per line. Used when “Only these paths” is chosen." variant="top">
          <KTextarea id="rules-paths" name="paths" defaultValue={view.rules.protectedPaths.join("\n")} rows={3} spellCheck={false} placeholder={"infra/**\nmigrations/**"} aria-label="Protected paths" />
        </KFormRow>
        {view.approvers < 2 ? <KNote>{`Only ${view.approvers === 1 ? "one person" : "no one"} can approve on this project, so protected work would wait for a second approver. Add one in People first.`}</KNote> : null}
      </SettingsSectionForm>
    </KSettingsSection>
  );
}

/** Settings → Approval rules → Releases (docs/plans/auto-approve-green.md): who approves this project's releases. */
function ReleaseApprovalSection({ release: view }: { release: ReleaseApprovalView }): React.ReactElement {
  const since = view.setBy === null ? "" : ` · changed by ${view.setBy} on ${(view.at ?? "").slice(0, 10)}`;
  const current = view.auto ? "Releases approve themselves once the pull request’s CI and the release check pass on the exact commit. Anything red still asks you." : "Every release waits for your approval.";
  if (!view.canChange) return <KSettingsSection id="release-approval" title="Releases" state={since}><KNote>{current}</KNote><KNote>An approver of this project sets this.</KNote></KSettingsSection>;
  return (
    <KSettingsSection id="release-approval" title="Releases" state={since} lead={current}>
      <SettingsSectionForm form={{ id: "release-form", proof: "release-approval", action: "/settings/release-approval", gate: true, hidden: { repo: view.repo }, proofWhen: ["action", "auto"], confirm: "Approve releases automatically", fields: [
        { kind: "radios", name: "action", legend: "Releases", hint: "Turning this on asks for your password, every time, even in Fast mode.", current: view.auto ? "auto" : "ask", items: [
          { value: "ask", label: "Ask me", text: "A release deploys only after you approve it with your passkey." },
          { value: "auto", label: "Approve automatically when checks pass", text: "You’re told when a release approves itself. A failed check, red CI or a CI failure after the deploy still stops and asks you." },
        ] },
      ] }} />
      <HiddenPostForm action="/release/start" hiddenFields={{ repo: view.repo }} className="k-form" data-release-start-form="">
        <KActs>
          <KButton sm type="submit" label="Start release" />
        </KActs>
      </HiddenPostForm>
    </KSettingsSection>
  );
}

/** Settings → Approvals and safety → Finish green results automatically (auto-finish.ts): one switch for this project. */
function AutoFinishSection({ view }: { view: AutoFinishView }): React.ReactElement {
  const hint = view.fast ? "Only in Fast mode. Results that need you still wait." : "Only in Fast mode, which is off. Results wait for you.";
  if (!view.canChange) {
    return <KSettingsSection id="auto-finish" title="Finish green results automatically"><KNote>{(view.on ? "On. " : "Off. ") + hint}</KNote></KSettingsSection>;
  }
  return (
    <KSettingsSection id="auto-finish" title="Finish green results automatically">
      <SettingsSectionForm form={{ id: "auto-finish-form", proof: "auto-finish", action: "/settings/auto-finish", gate: true, hidden: { repo: view.repo }, proofWhen: ["on", "1"], confirm: "Finish green results automatically", fields: [] }}>
        <KFormRow label="Finish green results automatically" hint={hint} variant="inline">
          <KSwitchInput id="auto-finish-on" name="on" label="On" defaultChecked={view.on} value="1" aria-label="Finish green results automatically" />
        </KFormRow>
      </SettingsSectionForm>
    </KSettingsSection>
  );
}

function ComputerSetting({ name, app, repo, allowed }: { name: string; app: string; repo: string; allowed: boolean }) {
  const label = app ? name : "Project · " + name;
  return (
    <SettingsSectionForm form={{
      id: "computer-" + (app || "project"), action: "/settings/computer-use/apps",
      hidden: { app, repo, action: allowed ? "remove" : "add" }, fields: [], save: null,
      ...(allowed ? {} : { proof: "computer-use", confirm: app ? "Allow tasks to request " + name + " in all enabled projects" : "Allow tasks in " + name + " to request computer use" }),
    }}>
      <KFormRow label={label} hint={allowed ? "Allowed" : "Off"} variant="inline">
        <KButton sm type="submit" variant="tinted" label={allowed ? "Remove" : "Allow"} />
      </KFormRow>
    </SettingsSectionForm>
  );
}

export function ApprovalPageView({
  fast,
  facts,
  projects,
  chosen,
  rules,
  release,
  autoFinish,
  computer,
  mode,
  advanced,
  said,
  problem,
}: {
  facts: Pick<SettingsFacts, "permission" | "quality" | "said" | "problem">;
  projects: readonly SettingsProjectChoice[];
  chosen: string;
  rules: ApprovalRulesView;
  release: ReleaseApprovalView | null;
  fast?: import("../../fast-approvals.js").FastApprovalView | null | undefined;
  autoFinish?: AutoFinishView | null;
  computer?: Extract<import("./settings-types.js").SettingsBrowserView, { kind: "settings-approval" }>["computer"];
  mode: string;
  advanced?: { on: boolean; modeActive: boolean; policy?: string | null } | undefined;
  said: string | null;
  problem: string | null;
}): React.ReactElement {
  return (
    <KSettingsShell group="approval" title="Approvals and safety" lead="How much runs without asking, and who approves the rest.">
      <SettingsAnswer said={facts.said} problem={facts.problem} />
      {fast ? (
        <KSettingsSection id="fast-approvals" title="Fast" lead="Unlock routine phone approvals for 1 hour. People and the lead can approve plans within saved settings. Toolroll approves releases only after all required checks pass.">
          <KNote>Always confirm changes to people, roles, access or tokens, permanent deletion or archiving, computer viewing or control, and releases without passing checks.</KNote>
          <details><summary>Projects ({fast.projects.length}) and phones ({fast.phones})</summary>
            <KNote>{fast.projects.join(", ")}</KNote>
          </details>
          {fast.restore ? <KNote>{fast.restore}</KNote> : null}
          {fast.problem ? <><KSwitchInput disabled label="Use Fast" checked={fast.on} /><KNote>{fast.problem}</KNote></> : (
            <SettingsSectionForm form={{ id: "fast-approvals-form", proof: "fast-approvals", action: "/settings/fast-approvals",
              native: true, hidden: { digest: fast.digest }, confirm: fast.on ? "Restore previous approvals" : "Turn on Fast", fields: [] }}>
              <KSwitchInput id="fast-approvals-on" name="on" label="Use Fast" defaultChecked={fast.on} value="1" />
            </SettingsSectionForm>
          )}
        </KSettingsSection>
      ) : null}
      {facts.permission !== null || facts.quality !== null ? (
        <KSettingsSection id="defaults" title="Defaults for new tasks" lead="Approved tasks keep their own setting.">
          {facts.permission !== null ? (
            facts.permission.canManage ? (
              <SettingsSectionForm
                form={{
                  id: "permission-form",
                  proof: "permission-default",
                  action: "/settings/permission-default",
                  gate: true,
                  proofWhen: ["permission-mode", "bypassPermissions"],
                  said: facts.permission.changed,
                  confirm: "Start new tasks with Full access",
                  fields: [
                    {
                      kind: "radios",
                      name: "permission-mode",
                      legend: "Unattended permissions",
                      hint: "Full access lets builds run any command without asking. Choosing it asks for your password.",
                      current: facts.permission.mode,
                      items: [
                        { value: "auto", label: "Auto", text: "Asks before risky actions." },
                        {
                          value: "bypassPermissions",
                          label: "Full access",
                          text: "Never asks and can change files anywhere on this computer. Trusted repositories only.",
                        },
                      ],
                    },
                  ],
                }}
              />
            ) : (
              <KFormRow label="Unattended permissions" hint="An approver can change this." variant="inline">
                <span>{facts.permission.mode === "bypassPermissions" ? "Full access" : "Auto"}</span>
              </KFormRow>
            )
          ) : null}
          {facts.quality !== null ? (
            facts.quality.canManage ? (
              <SettingsSectionForm
                form={{
                  id: "quality-form",
                  proof: "quality-default",
                  action: "/settings/quality-default",
                  gate: true,
                  said: facts.quality.changed,
                  fields: [
                    {
                      kind: "radios",
                      name: "quality-mode",
                      legend: "Quality",
                      hint: "Publishing and deploying still need their own approval.",
                      current: facts.quality.mode,
                      items: [
                        { value: "default", label: "Default", text: "Everyday agents and the repository check." },
                        { value: "strict", label: "Strict / release", text: "Strongest agents. Release approval stays separate." },
                      ],
                    },
                  ],
                }}
              />
            ) : (
              <KFormRow label="Quality" hint="An approver can change this." variant="inline">
                <span>{qualityModeTitle(facts.quality.mode)}</span>
              </KFormRow>
            )
          ) : null}
        </KSettingsSection>
      ) : null}

      {chosen === "" ? (
        <KSettingsSection id="rules" title="Approval rules">
          <KNote>Add a project to set its approval rules.</KNote>
        </KSettingsSection>
      ) : (
        <>
          <SettingsProjectPicker action="/settings/approval" projects={projects} chosen={chosen} />
          <ApprovalRulesSection rules={rules} said={said} problem={problem} />
          {release !== null ? <ReleaseApprovalSection release={release} /> : null}
          {autoFinish != null ? <AutoFinishSection view={autoFinish} /> : null}
        </>
      )}

      {computer && (
        <KSettingsSection id="computer-use" title="Computer use" lead="Pair this Mac in the Toolroll app under Settings → Connection & Account → Computer use. Each window needs your permission.">
          <SettingsAnswer said={null} problem={computer.problem} />
          <h3>Apps for all enabled projects</h3>
          {computer.apps.map(({ id, name, allowed }) => (
            <ComputerSetting key={id} name={name} app={id} repo={chosen} allowed={allowed} />
          ))}
          {chosen && computer.open && <KNote>Computer use is blocked until you limit this project’s network access to allowed hosts.</KNote>}
          {chosen && (!computer.open || computer.enabled) && (
            <ComputerSetting name={projects.find(p => p.repo === chosen)?.name ?? chosen} app="" repo={chosen} allowed={computer.enabled} />
          )}
        </KSettingsSection>
      )}

      <KNote>
        <b>Which setting wins:</b> protected work and policy limits always apply; then a project’s operating mode; then these defaults.
      </KNote>

      <nav className="k-slinks" aria-label="In this group">
        {advanced === undefined || advanced.on || advanced.modeActive ? (
          <a className="k-slink" href="/mode">
            <span className="k-slink-body">
              <span className="k-slink-t">Operating mode</span>
              <span className="k-slink-s">{mode}</span>
            </span>
            <span className="k-slink-arr">›</span>
          </a>
        ) : null}
        {advanced === undefined || advanced.on || (advanced.policy ?? null) !== null ? (
          <a className="k-slink" href="/settings/policy">
            <span className="k-slink-body">
              <span className="k-slink-t">Policy</span>
              <span className="k-slink-s">{advanced?.policy ?? "Limits no task can go past, whatever its mode or approver"}</span>
            </span>
            <span className="k-slink-arr">›</span>
          </a>
        ) : null}
        <a className="k-slink" href="/caps">
          <span className="k-slink-body">
            <span className="k-slink-t">Requirements</span>
            <span className="k-slink-s">What builders are missing for waiting work</span>
          </span>
          <span className="k-slink-arr">›</span>
        </a>
        <a className="k-slink" href="/settings/projects">
          <span className="k-slink-body">
            <span className="k-slink-t">Network, writes and sandbox</span>
            <span className="k-slink-s">Set for each project</span>
          </span>
          <span className="k-slink-arr">›</span>
        </a>
      </nav>
    </KSettingsShell>
  );
}

const TERMINAL_UPDATE_PHASES = new Set(["complete", "restored", "refused", "cancelled"]);
const FAILED_UPDATE_PHASES = new Set(["restored", "refused", "needs-attention", "rolling-back"]);

function updateStepChip(state: string): { word: string; tone: "" | "live" | "done" | "failed" } {
  if (state === "done") return { word: "Finished", tone: "done" };
  if (state === "now") return { word: "Running", tone: "live" };
  if (state === "failed") return { word: "Failed", tone: "failed" };
  if (state === "waiting") return { word: "Queued", tone: "" };
  return { word: state, tone: "" };
}

export function UpdatesPageView({
  view,
  said,
  problem,
}: {
  view: Extract<SettingsBrowserView, { kind: "settings-updates" }>["view"];
  said: string | null;
  problem: string | null;
}): React.ReactElement {
  const [journal, setJournal] = useState<UpdateJournalData | null>(view.journal);
  const [running, setRunning] = useState(view.running);
  const [reconnecting, setReconnecting] = useState(false);
  const [servedVersion, setServedVersion] = useState(view.current);
  const [expectedRestartSeconds, setExpectedRestartSeconds] = useState<number>(view.journal?.expectedRestartSeconds ?? view.expectedRestartSeconds ?? 60);
  const [carryingOver, setCarryingOver] = useState<number>(view.journal?.carryingOver ?? view.carryingOver ?? 0);

  const isActive = journal !== null && !TERMINAL_UPDATE_PHASES.has(journal.phase);
  const shouldPoll = view.active || isActive || running || reconnecting;

  useEffect(() => {
    if (!shouldPoll) return;
    let cancelled = false;
    const poll = () => {
      void fetch("/settings/updates?format=status", { cache: "no-store" })
        .then((r) => {
          if (!r.ok) {
            if (!cancelled) setReconnecting(true);
            return null;
          }
          return r.json() as Promise<{ done?: boolean; journal?: UpdateJournalData | null; running?: boolean; version?: string; expectedRestartSeconds?: number; carryingOver?: number }>;
        })
        .then((data) => {
          if (cancelled || !data) return;
          setReconnecting(false);
          if (data.journal !== undefined) setJournal(data.journal);
          if (data.running !== undefined) setRunning(data.running);
          if (typeof data.expectedRestartSeconds === "number") setExpectedRestartSeconds(data.expectedRestartSeconds);
          if (typeof data.carryingOver === "number") setCarryingOver(data.carryingOver);
          if (data.version && data.version !== view.current) {
            setServedVersion(data.version);
            clearInterval(id);
            if (typeof window !== "undefined") window.location.reload();
            return;
          }
          if (data.done) {
            clearInterval(id);
            if (data.journal?.phase === "complete" && typeof window !== "undefined") window.location.reload();
          }
        })
        .catch(() => {
          if (!cancelled) setReconnecting(true);
        });
    };
    const id = setInterval(poll, 1500);
    return () => { cancelled = true; clearInterval(id); };
  }, [shouldPoll, view.current]);

  const carrySummary = carryingOver > 0
    ? `Expected restart: about ${expectedRestartSeconds}s · ${carryingOver} running ${carryingOver === 1 ? "agent" : "agents"} ${journal?.phase === "complete" ? "carried over" : "will carry over"}.`
    : `Expected restart: about ${expectedRestartSeconds}s.`;

  const newerVersion = "version" in view.latest && view.latest.version !== servedVersion ? view.latest.version : null;
  const latestText =
    "version" in view.latest
      ? newerVersion !== null
        ? `Toolroll ${view.latest.version} is available`
        : view.latest.version
      : "problem" in view.latest
        ? view.latest.problem
        : "off" in view.latest
          ? "Update checks are off."
          : "Not checked for a newer release yet.";

  const journalFailed = journal !== null && FAILED_UPDATE_PHASES.has(journal.phase);
  const progressTitle = reconnecting
    ? "Restarting Toolroll"
    : journal === null
      ? ""
      : journal.phase === "complete"
        ? `Updated to ${journal.targetVersion}`
        : journal.phase === "cancelled"
          ? `Update to ${journal.targetVersion} cancelled`
          : journalFailed
            ? `Update to ${journal.targetVersion} stopped`
            : `Updating to ${journal.targetVersion}`;

  return (
    <KSettingsShell group="system" title="Updates" lead={`Installed Toolroll ${servedVersion} (${view.method}).`} sub back="/settings/system">
      <SettingsAnswer said={said} problem={problem} />
      {view.waiting && !isActive ? (
        <KNotice>{view.waiting.words}</KNotice>
      ) : null}
      {view.drift ? (
        <div data-runtime-drift="">
          <KInfoLine>
            {view.drift.message ? (
              view.drift.message.split("`").map((part, idx) => (idx % 2 === 1 ? <KCode key={idx}>{part}</KCode> : part))
            ) : (
              <>
                Toolroll {view.drift.installed} is installed on disk, while {view.drift.running} is running. Restart Toolroll to switch.
              </>
            )}
          </KInfoLine>
        </div>
      ) : null}

      {journal ? (
        <KSettingsSection id="update-live" title={progressTitle} data-update-phase={journal.phase}>
          {reconnecting ? (
            <KInfoLine>Reconnecting automatically once the new version is ready. {carrySummary}</KInfoLine>
          ) : journal.error ? (
            <KNotice>{journal.error}</KNotice>
          ) : isActive ? (
            <KInfoLine>{carrySummary}</KInfoLine>
          ) : null}
          {!isActive && !journal.error && journal.detail ? <KNote>{journal.detail}</KNote> : null}
          <div className="k-srecs">
            {journal.steps.map((s, idx) => {
              const chip = updateStepChip(s.state);
              return (
                <KSettingsRecord
                  key={idx}
                  title={
                    <>
                      {s.name} <KChip word={chip.word} tone={chip.tone} />
                    </>
                  }
                  sub={s.detail ?? undefined}
                />
              );
            })}
          </div>
          {journal.cancellable ? (
            <KActs>
              <PostButton action="/settings/updates/cancel" label="Cancel update" variant="tinted" />
            </KActs>
          ) : null}
        </KSettingsSection>
      ) : null}

      {newerVersion !== null && !isActive && !reconnecting ? (
        <KSettingsSection id="updates-available" title={`Update to ${newerVersion}`}>
          <KNote>{carrySummary}</KNote>
          <SettingsSectionForm
            form={{
              id: "updates-install-form",
              proof: "updates",
              action: "/settings/updates",
              hidden: { version: newerVersion },
              fields: [
                {
                  kind: "radios",
                  name: "when",
                  legend: "When to update",
                  current: "now",
                  items: [
                    { value: "now", label: "Now", text: "Start immediately. Running agents keep running and carry over." },
                    { value: "when-idle", label: "When idle", text: "Wait until running work finishes without pausing new work." },
                    { value: "tonight", label: "Tonight (03:00)", text: "Wait until 03:00, then update." },
                  ],
                },
              ],
              save: { label: `Update to ${newerVersion}`, variant: "primary" },
            }}
          />
        </KSettingsSection>
      ) : null}

      <KSettingsSection id="updates-status" title="Version">
        <KFacts rows={[["Installed", <KCode>{servedVersion}</KCode>], ["Latest", latestText], ["Install method", view.method]]} />
        <KActs>
          <PostButton action="/settings/updates/check" label="Check now" />
          {view.rollbackTo ? (
            <SettingsSectionForm
              form={{
                id: "updates-rollback-form",
                proof: "updates",
                action: "/settings/updates",
                hidden: { version: view.rollbackTo },
                save: { label: `Roll back to ${view.rollbackTo}`, variant: "tinted", sm: true },
                confirm: `Roll back to ${view.rollbackTo}`,
                fields: [],
              }}
            />
          ) : null}
        </KActs>
      </KSettingsSection>

      {view.whatsNew ? (
        <KSettingsSection id="updates-notes" title={`What’s new in ${view.whatsNew.version}`}>
          <ul>
            {view.whatsNew.notes.map((n, idx) => (
              <li key={idx}>{n}</li>
            ))}
          </ul>
          <KActs>
            <PostButton action="/settings/updates/seen" label="Dismiss" />
          </KActs>
        </KSettingsSection>
      ) : null}
    </KSettingsShell>
  );
}

export function KnowledgePageView({ state }: { state: Extract<SettingsBrowserView, { kind: "settings-knowledge" }> }): React.ReactElement {
  if (state.mode === "result" && state.result) {
    return (
      <KSettingsShell group="agents" title={state.result.title} sub back={state.result.backHref}>
        <p>{state.result.text}</p>
        <KActs>
          <KLinkButton href={state.result.backHref} label={state.result.backLabel} />
        </KActs>
      </KSettingsShell>
    );
  }
  if (state.mode === "history" && state.history) {
    const h = state.history;
    return (
      <KSettingsShell group="agents" title="Knowledge history" lead={h.repoName} sub back={`/settings/knowledge?repo=${encodeURIComponent(h.repo)}`}>
        {h.selected ? (
          <KSettingsSection id="knowledge-revision" title={`Revision ${h.selected.revision}`}>
            <pre className="recap">{h.selected.instructions}</pre>
            <HiddenPostForm
              action="/settings/knowledge/change"
              hiddenFields={{ repo: h.repo, action: "restore", identity: "", revision: String(h.selected.revision), restore: String(h.selected.revision) }}
            >
              <KActs>
                <KButton variant="primary" type="submit" label={`Restore version ${h.selected.revision}`} />
              </KActs>
            </HiddenPostForm>
          </KSettingsSection>
        ) : null}
        <KSettingsSection id="knowledge-versions" title="Saved revisions">
          {h.versions.length === 0 ? (
            <KNote>No revisions recorded yet.</KNote>
          ) : (
            <div className="k-srecs">
              {h.versions.map((v) => (
                <KSettingsRecord
                  key={v.revision}
                  title={`Revision ${v.revision}`}
                  sub={`${v.summary} · by ${v.actor}`}
                  when={v.at}
                  action={
                    <PostButton action="/settings/knowledge/change" fields={{
                        repo: h.repo,
                        action: "restore",
                        identity: "",
                        revision: String(v.revision),
                        restore: String(v.revision),
                      }} variant="tinted" label="Restore" />
                  }
                />
              ))}
            </div>
          )}
        </KSettingsSection>
      </KSettingsShell>
    );
  }

  const v = state.view!;
  return (
    <KSettingsShell group="agents" title="Knowledge" lead={`What agents know about ${v.repoName}.`} sub back="/settings/agents">
      {/* Saving says so where a person (and a screen reader) is told: a status line. */}
      {state.said && !state.problem ? <p role="status">{state.said}</p> : <SettingsAnswer said={state.said} problem={state.problem} />}
      {state.errorMessage ? <KNotice>{state.errorMessage}</KNotice> : null}
      <SettingsProjectPicker action="/settings/knowledge" projects={state.projects} chosen={v.repo} />
      {!v.stale && <KLinkButton variant="ghost" href={"/library?kind=reference&project=" + encodeURIComponent(v.identity)} label="View references in Library" />}
      {v.stale ? (
        <KSettingsSection id="knowledge-stale" title="Saved knowledge">
          <p className="k-notice info" role="status">
            This project's saved knowledge is from before a change; review and apply it.
          </p>
          {v.stale.instructions ? <pre className="recap">{v.stale.instructions}</pre> : null}
          <HiddenPostForm
            action="/settings/knowledge/change"
            hiddenFields={{ repo: v.repo, action: "apply", identity: v.identity, revision: String(v.revision) }}
          >
            <KActs>
              <KButton variant="primary" type="submit" label="Apply saved knowledge" />
            </KActs>
          </HiddenPostForm>
        </KSettingsSection>
      ) : null}

      {/* Saved knowledge from before a change: one notice and one action above; editing waits until it is applied. */}
      {v.stale ? null : <KSettingsSection id="instructions" title="Instructions" lead="What every task in this project reads first.">
        <pre className="k-scode">{v.instructions || "No project instructions yet."}</pre>
        <KDisclose summary={v.instructions ? "Edit instructions" : "Add instructions"} open={state.draft?.instructions !== undefined}>
          <HiddenPostForm
            action="/settings/knowledge/change"
            hiddenFields={{ repo: v.repo, action: "instructions", identity: v.identity, revision: String(v.revision) }}
          >
            <KTextarea id="knowledge-instructions" name="instructions" defaultValue={state.draft?.instructions ?? v.instructions} rows={5}
              aria-label="Project instructions" maxLength={4000} placeholder="Goals, preferences, and what good work looks like…" />
            <KActs>
              <KButton sm type="submit" label="Save instructions" />
              {v.versionsCount > 0 ? (
                <KLinkButton href={`/settings/knowledge?repo=${encodeURIComponent(v.repo)}&history=1`} variant="ghost" label={`History (${v.versionsCount})`} />
              ) : null}
            </KActs>
          </HiddenPostForm>
        </KDisclose>
      </KSettingsSection>}

      <KSettingsSection id="knowledge-index" title="Relevant code" state={` · ${v.indexStatus}`}>
        <form method="get" action="/settings/knowledge" className="k-acts k-picker" role="search">
          <input type="hidden" name="repo" value={v.repo} />
          <label className="k-frow">
            <span className="k-flabel">Find code</span>
            <input className="k-inp" name="q" type="search" defaultValue={v.searchQuery ?? ""} maxLength={1000} placeholder="A feature, file or symbol" />
          </label>
          <KButton sm type="submit" label="Search" />
        </form>
        {v.searchResult ? (
          <div className="k-stack">
            <KNote>
              {v.searchResult.engine === "typescript-ast" ? "Code relationships" : "Source search"}
              {v.searchResult.mode === "impact" ? " · possible change impact" : ""}
            </KNote>
            {v.searchResult.excerpts.length > 0 ? (
              v.searchResult.excerpts.map((one, idx) => (
                <details key={`${one.file}:${one.line}:${idx}`}>
                  <summary>
                    {one.file}:{one.line}
                    {one.symbol ? ` · ${one.symbol}` : ""}
                  </summary>
                  <p className="k-note">{one.reason}</p>
                  <pre className="k-scode">{one.text}</pre>
                  <a className="k-link" href={`/settings/knowledge?repo=${encodeURIComponent(v.repo)}&mode=impact&q=${encodeURIComponent(one.file)}`}>
                    What this may affect
                  </a>
                </details>
              ))
            ) : (
              <KNote>No matching source was found in this bounded search.</KNote>
            )}
            {v.searchResult.relationships.length > 0 ? (
              <details>
                <summary>Related files</summary>
                <ul>
                  {v.searchResult.relationships.map((one, idx) => (
                    <li key={`${one.from}:${one.to}:${idx}`}>
                      {one.from} → {one.to} · {one.kind}
                    </li>
                  ))}
                </ul>
              </details>
            ) : null}
            <details>
              <summary>Context details</summary>
              <p>
                {v.searchResult.status}
                {v.searchResult.head ? ` · checkout ${v.searchResult.head.slice(0, 8)}` : ""}
              </p>
              {v.searchResult.warnings.map((w, idx) => (
                <p key={idx}>{w}</p>
              ))}
            </details>
          </div>
        ) : null}
        {v.indexDetail ? <KNote>{v.indexDetail}</KNote> : null}
        <PostButton action="/settings/knowledge/refresh" fields={{ repo: v.repo }} variant="tinted" label="Refresh code index" acts />
      </KSettingsSection>

      <KSettingsSection id="knowledge-decisions" title={`Decisions (${v.decisions.length})`}>
        {v.decisions.length > 0 ? (
          <div className="k-srecs">
            {v.decisions.map((d) => (
              <KSettingsRecord
                key={d.id}
                title={d.claim}
                sub={`${d.why} · ${d.source}`}
                when={d.at}
                action={
                  d.retiredAt === null ? (
                    <PostButton action="/settings/knowledge/decision" fields={{
                        repo: v.repo,
                        action: "retire",
                        decision: String(d.id),
                        reason: "retired",
                      }} variant="ghost" label="Retire" />
                  ) : (
                    <KChip word="Retired" />
                  )
                }
              />
            ))}
          </div>
        ) : (
          <KNote>No recorded decisions yet.</KNote>
        )}
        <KDisclose summary="Record a decision">
          <HiddenPostForm action="/settings/knowledge/decision" hiddenFields={{ repo: v.repo, action: "record" }}>
            <KFormRow label="Decision">
              <KInput id="decision-claim" name="claim" defaultValue={state.draft?.claim ?? ""} required />
            </KFormRow>
            <KFormRow label="Why">
              <KTextarea id="decision-why" name="why" defaultValue={state.draft?.why ?? ""} />
            </KFormRow>
            <KActs>
              <KButton type="submit" label="Record decision" />
            </KActs>
          </HiddenPostForm>
        </KDisclose>
      </KSettingsSection>
    </KSettingsShell>
  );
}

export function LearningPageView({ state }: { state: Extract<SettingsBrowserView, { kind: "settings-learning" }> }): React.ReactElement {
  if (state.errorMessage || !state.view) {
    return (
      <KSettingsShell group="agents" title="Learning" sub back="/settings/agents">
        <KNotice>{state.errorMessage ?? "Learning is unavailable."}</KNotice>
        {state.reloadHref ? (
          <KActs>
            <KLinkButton href={state.reloadHref} label="Reload Learning" />
          </KActs>
        ) : null}
      </KSettingsShell>
    );
  }
  const v = state.view;
  return (
    <KSettingsShell group="agents" title="Learning" lead={`Lessons kept from finished work in ${v.repoName}.`} sub back="/settings/agents">
      <SettingsAnswer said={state.said} problem={state.problem} />
      <SettingsProjectPicker action="/settings/learning" projects={state.projects} chosen={v.repo} />
      <KSettingsSection id="learning-lessons" title={`Lessons (${v.lessons.length})`}>
        {v.lessons.length === 0 ? (
          <KNote>No lessons recorded for this project yet.</KNote>
        ) : (
          <div className="k-srecs">
            {v.lessons.map((lesson) => (
              <KSettingsRecord
                key={`${lesson.id}-${lesson.version}`}
                title={
                  <>
                    {lesson.title} <KChip word={lesson.state} tone={lesson.state === "active" ? "done" : ""} />
                  </>
                }
                sub={
                  lesson.kind === "system"
                    ? `System suggestion · No change applied · ${lesson.rule} · ${lesson.evidence}`
                    : `${lesson.rule} · ${lesson.evidence}`
                }
                action={
                  lesson.kind === "system" ? null : (
                    <PostButton action="/settings/learning/change" fields={{
                        repo: v.repo,
                        action: lesson.state === "active" ? "disable" : "adopt",
                        identity: v.identity,
                        revision: String(v.revision),
                        lesson: String(lesson.id),
                        version: String(lesson.version),
                        sha: lesson.sha,
                      }} variant="tinted" label={lesson.state === "active" ? "Disable" : "Adopt"} />
                  )
                }
              />
            ))}
          </div>
        )}
      </KSettingsSection>
    </KSettingsShell>
  );
}

/** Two different OpenRouter keys are saved (the lead's old one and the one in Settings → Agents): Toolroll uses the
 * Agents one until a person picks which to keep (openrouter-key.ts). One line and two choices, with a step-up. */
function OpenRouterKeyChoice() {
  const [password, setPassword] = useState("");
  return (
    <KSettingsSection id="lead-openrouter-key" title="OpenRouter key" lead="Two different OpenRouter keys are saved. Toolroll uses the one in Settings → Agents until you choose.">
      <HiddenPostForm action="/settings/openrouter-key/keep" data-openrouter-key-keep="">
        <StepUpField proof="openrouter-key-keep" id="openrouter-key-keep-pw" value={password} onChange={setPassword} />
        <KActs>
          <KButton type="submit" name="keep" value="stored" label="Keep the Agents key" />
          <KButton variant="ghost" type="submit" name="keep" value="lead" label="Keep the lead’s key" />
        </KActs>
      </HiddenPostForm>
    </KSettingsSection>
  );
}

export function LeadPageView({ data, said, problem }: { data: LeadViewData; said: string | null; problem: string | null }): React.ReactElement {
  const cur = data.current;
  const returnTo = data.facts.returnTo;
  // A save says so once, beside the Save of the form it was.
  const savedLine = (which: string) => data.saved === which ? <span className="k-ssave-said" role="status">Saved.</span> : null;
  return (
    <KSettingsShell group="agents" title={data.subagentMode ? "Subagents" : "Lead"} sub back="/settings/agents">
      {problem ? <KNotice>{problem.charAt(0).toUpperCase() + problem.slice(1)}</KNotice> : said ? <p className="k-notice info" role="status">{said}</p> : null}
      {!data.subagentMode ? (
        cur === null ? (
          data.signedIn !== null ? (
            <KSettingsSection id="lead-runs" title="What runs the lead" lead="The lead is off.">
              <HiddenPostForm action="/settings/lead/on" hiddenFields={{ return: data.facts.returnTo }}>
                <KActs>
                  <KButton variant="primary" type="submit" label={`Use your ${data.signedIn} sign-in`} />
                </KActs>
              </HiddenPostForm>
            </KSettingsSection>
          ) : (
            <KSettingsSection id="lead-runs" title="What runs the lead" lead="The lead is off. Sign in an agent on this computer to turn it on:">
              <KCode>{data.command}</KCode>
              <PostButton action="/lead/check" fields={{ return: data.facts.returnTo }} label="Check again" acts />
            </KSettingsSection>
          )
        ) : data.words !== null ? (
          <KSettingsSection id="lead-runs" title="What runs the lead" lead={`The lead uses ${data.words}.`}>
            <KNote>
              {`${cur.model === "default" ? "Its default model" : `Model ${cur.model}`} · ${cur.dailyTurns > 0 ? `up to ${cur.dailyTurns} turns a day` : "no daily limit"} · no dollar spend. Every action it proposes waits for you to confirm it.`}
            </KNote>
          </KSettingsSection>
        ) : (
          <KSettingsSection
            id="lead-runs"
            title="What runs the lead"
            lead={`The lead uses the ${cur.provider === "anthropic-api" ? "Anthropic" : "OpenRouter"} API with ${cur.model}.`}
          >
            <KNote>{`Up to ${money(cur.weeklyCeilingMicrousd)} a week · ${cur.dailyTurns > 0 ? `up to ${cur.dailyTurns} turns a day` : "no daily limit"}.`}</KNote>
          </KSettingsSection>
        )
      ) : null}

      {data.openrouterConflict === true && !data.subagentMode ? <OpenRouterKeyChoice /> : null}

      {data.identity !== undefined ? (
        <KSettingsSection id="lead-identity" title="Name and persona">
          <HiddenPostForm action="/settings/lead/identity" data-lead-identity="">
            <KFormRow label="Name your lead">
              <KInput id="lead-name" name="name" defaultValue={data.identity.name} maxLength={40} autoComplete="off" required aria-label="Name your lead" />
            </KFormRow>
            <KFormRow label="Persona" hint="How it talks to you." variant="top">
              <KTextarea id="lead-persona" name="persona" rows={4} defaultValue={data.identity.persona} maxLength={600} aria-label="Persona" />
            </KFormRow>
            <div className="k-ssave">{savedLine("1")}<KButton sm type="submit" label="Save" /></div>
          </HiddenPostForm>
        </KSettingsSection>
      ) : null}

      {data.about !== undefined ? (
        <KSettingsSection id="lead-about" title="What your lead knows about you">
          <HiddenPostForm action="/settings/lead/about" data-lead-about="">
            <KFormRow label="About you" hint="One per line, up to 20. Used in every project and every chat." variant="top">
              <KTextarea id="lead-about-text" name="about" rows={Math.min(10, Math.max(4, data.about.length + 1))} defaultValue={data.about.join("\n")} maxLength={20 * 200}
                placeholder={"Keep copy terse.\nI test changes myself."} aria-label="What your lead knows about you" />
            </KFormRow>
            <div className="k-ssave">{savedLine("about")}<KButton sm type="submit" label="Save" /></div>
          </HiddenPostForm>
        </KSettingsSection>
      ) : null}

      {data.quick !== undefined && cur !== null ? (
        <KSettingsSection id="lead-quick" title="Quick answers"
          lead={cur.provider === "claude-subscription"
            ? `Short questions about what's going on, like "what's running?", are answered by ${data.quick.model}, a faster model. Anything that asks for a change still goes to the lead's main model.`
            : "Short questions about what's going on can go to a faster model. This works only when the lead uses the Anthropic membership."}>
          {data.quick.canChange ? (
            <HiddenPostForm action="/settings/lead/quick" data-lead-quick="">
              <KSwitchInput id="lead-quick" name="enabled" label="Quick answers use a faster model" defaultChecked={data.quick.on} />
              <div className="k-ssave">{savedLine("quick")}<KButton sm type="submit" label="Save" /></div>
            </HiddenPostForm>
          ) : <KNote>{data.quick.on ? "On." : "Off."}</KNote>}
        </KSettingsSection>
      ) : null}

      {!data.subagentMode && data.webSearch !== undefined ? (
        <KSettingsSection
          id="lead-web"
          title="Search the web"
          state={data.webSearch.on ? " · On" : " · Off"}
          lead={
            data.webSearch.on
              ? "Your lead can search the public web, read public pages, and read public GitHub repositories."
              : "Let your lead search the public web, read public pages, and read public GitHub repositories."
          }
        >
          {data.webSearch.canChange ? (
            <HiddenPostForm
              action="/settings/lead/quick"
              hiddenFields={{ setting: "web", enabled: data.webSearch.on ? "off" : "on" }}
              data-lead-web=""
            >
              <div className="k-ssave">
                {savedLine("web")}
                <KButton sm type="submit" label={data.webSearch.on ? "Turn off" : "Turn on"} />
              </div>
            </HiddenPostForm>
          ) : (
            <KNote>An installation approver can change this.</KNote>
          )}
        </KSettingsSection>
      ) : null}

      {(data.promises?.length ?? 0) > 0 ? (
        <KSettingsSection id="lead-promises" title="Promises" lead="What the lead said it would follow up on. Each is reported once, then dropped after 7 days.">
          {data.promises!.map((p) => (
            <KSettingsRecord
              key={p.id}
              data-promise={p.id}
              title={p.what}
              sub={`${p.when.charAt(0).toUpperCase() + p.when.slice(1)}${p.until === undefined ? "" : ` · until ${new Date(p.until).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" })}`}`}
              action={<PostButton action="/settings/lead/promise/cancel" fields={{ return: returnTo, promise: String(p.id) }} label="Cancel" />}
            />
          ))}
        </KSettingsSection>
      ) : null}

      <KSettingsSection id="subagents" title="Subagents" right={<KLinkButton sm href="/settings/lead/subagents?add=1#add" data-add-subagent="" label="Add subagent" />}>
        {data.subagents.length === 0 ? <KNote>None yet. Your lead can ask one for help once it's here.</KNote> : (
          <div className="k-slinks">
            {data.subagents.map((one) => (
              <a key={one.id} className="k-slink noico" href={`/settings/lead/subagents/${one.id}`}>
                <span className="k-sl"><span className="k-sl-t"><span>{one.name}</span></span><span className="k-sl-h">{`${one.role}${one.status === "Paused" ? " · Paused" : ""}`}</span></span>
                <span className="k-slink-r" /><span className="k-chev" aria-hidden="true" />
              </a>
            ))}
          </div>
        )}
      </KSettingsSection>

      {!data.subagentMode ? <StandingDirectionsSection /> : null}

      {!data.subagentMode ? (
        <KSettingsSection
          id="lead-evals"
          title="Head-to-head evals"
          lead={data.compareEval == null
            ? undefined
            : `${data.compareEval.mode === "real" ? "Real" : "Scripted"} · ${data.compareEval.taskCount} tasks · k=${data.compareEval.k}`}
        >
          {data.compareEval == null ? (
            <KNote>No head-to-head runs saved yet. Run toolroll evals compare to compare Lead against Claude, Codex and Neon.</KNote>
          ) : (
            <>
              {data.compareEval.arms.map(arm => (
                <KSettingsRecord
                  key={arm.arm}
                  title={arm.label}
                  sub={`${arm.checksSummary} · ${arm.findingsSummary} · ${arm.medianTime} · ${arm.costSummary}`}
                />
              ))}
              {data.compareEval.tasks.length > 0 ? (
                <KDisclose summary="Task breakdown">
                  {data.compareEval.tasks.map(row => (
                    <KSettingsRecord key={row.taskId} title={row.taskId} sub={row.outcomes} />
                  ))}
                </KDisclose>
              ) : null}
            </>
          )}
        </KSettingsSection>
      ) : null}

      <KDisclose summary="Advanced">
      <KSettingsSection
        id="lead-config"
        title="Model and limits"
        lead={
          data.subscription
            ? "The membership provider runs without repository tools, in a temporary directory. Only Toolroll can turn an action it proposes into a confirmation card."
            : "Changing these always asks for your password, typed."
        }
      >
        <SettingsSectionForm
          form={{
            id: "lead-config-form",
            proof: "lead-config",
            action: "/chat/config",
            gate: cur !== null,
            hidden: { return: data.facts.returnTo },
            save: { label: cur === null ? "Turn the lead on" : "Save" },
            confirm: cur === null ? "Turn the lead on" : "Change the lead's model and limits",
            fields: [
              {
                kind: "select",
                id: "lead-provider",
                name: "provider",
                label: "Provider",
                current: cur?.provider ?? "claude-subscription",
                items: [
                  ["codex-subscription", "Codex membership (signed-in CLI)"],
                  ["claude-subscription", "Anthropic membership (signed-in CLI)"],
                  ["anthropic-api", "Anthropic API (direct)"],
                  ["openrouter-api", "OpenRouter API (direct)"],
                ],
              },
              {
                kind: "input",
                id: "lead-model",
                name: "model",
                label: "Model",
                hint: "Use default for your membership's current model. A direct API model needs a pinned price.",
                value: cur?.model ?? "default",
              },
              {
                kind: "input",
                id: "lead-weekly",
                name: "weekly-usd",
                label: "Weekly ceiling",
                hint: "Direct API only, in dollars. Leave blank when choosing a membership.",
                value: cur === null || data.subscription ? "" : (cur.weeklyCeilingMicrousd / 1_000_000).toFixed(2),
              },
              {
                kind: "input",
                id: "lead-turns",
                name: "daily-turns",
                label: "Daily turns",
                hint: "Blank means no limit on a membership; 50 on a direct API.",
                value: cur === null || cur.dailyTurns === 0 ? "" : String(cur.dailyTurns),
                clearOn: {
                  field: "provider",
                  from: ["anthropic-api", "openrouter-api"],
                  to: ["claude-subscription", "codex-subscription", "gemini-subscription", "grok-subscription"],
                },
              },
              {
                kind: "secret",
                id: "lead-own-key",
                name: "key",
                label: "The lead's own key",
                hint: `Direct API only. Leave empty to keep the one you have. ${data.keyWords}.`,
                placeholder: "Paste a key",
              },
            ],
          }}
        />
      </KSettingsSection>


        <KSettingsSection id="lead-key" title="The lead's own key"
          lead="A direct API key the lead uses instead of a membership. A pasted key is kept in a file only this account can read, never in the database, and never shown again. ANTHROPIC_API_KEY or OPENROUTER_API_KEY in the environment always wins.">
          {data.facts.keyFacts.map((one) => (
            <KSettingsRecord
              key={one.provider}
              title={one.provider}
              sub={one.state === "none" ? "No key yet" : one.state === "environment" ? "From the environment" : `stored ${one.tail ?? ""}`.trim()}
              action={one.state !== "stored" ? undefined : (
                <SettingsSectionForm form={{ id: `lead-forget-${one.provider}`, proof: "lead-config", action: "/chat/config", hidden: { return: returnTo, "forget-key": one.provider },
                  save: { label: "Forget", variant: "danger" }, confirm: `Forget the lead's own ${one.provider} key`, fields: [] }} />
              )}
            />
          ))}
        </KSettingsSection>

        {cur !== null ? (
          <KSettingsSection id="lead-off" title="Turn the lead off">
            <SettingsSectionForm form={{ id: "lead-off-form", proof: "lead-config", action: "/chat/config", hidden: { return: returnTo, off: "1" },
              save: { label: "Turn the lead off", variant: "danger" }, confirm: "Turn the lead off", note: "The lead stops answering until you turn it on again.", fields: [] }} />
          </KSettingsSection>
        ) : null}
      </KDisclose>
    </KSettingsShell>
  );
}

export function ChatAppPageView({ data, said, problem }: { data: ChatAppViewData; said: string | null; problem: string | null }): React.ReactElement {
  return (
    <KSettingsShell group="alerts" title={data.title} lead={data.lead} sub back="/settings/alerts">
      <SettingsAnswer said={said} problem={problem} />
      <KSettingsSection id={`${data.app}-connection`} title="Connection" state={` · ${data.statusLine}`}>
        {data.credentialsSummary ? <KNote>{data.credentialsSummary}</KNote> : null}
        {data.setupInstructions.length > 0 ? (
          <ol className="k-note">
            {data.setupInstructions.map((line, idx) => (
              <li key={idx}>{line}</li>
            ))}
          </ol>
        ) : null}
        {data.manifestHref ? (
          <KActs>
            <KLinkButton href={data.manifestHref} sm label="Download Slack app manifest" />
          </KActs>
        ) : null}
        {data.webhookUrl ? <KFacts rows={[["Webhook URL", <KCode>{data.webhookUrl}</KCode>]]} /> : null}
        {data.webhookInstructions.map((line, idx) => (
          <KNote key={idx}>{line}</KNote>
        ))}
        {data.setupForm ? <SettingsSectionForm form={data.setupForm} /> : null}
        {data.disconnectForm ? <SettingsSectionForm form={data.disconnectForm} /> : null}
      </KSettingsSection>

      <KSettingsSection id={`${data.app}-pairing`} title="Your pairing">
        {data.app === "telegram" ? (
          <KNote>{data.unpairForm !== null ? "Your phone is paired." : "Your phone is not paired."}</KNote>
        ) : data.paired.length === 0 ? (
          <KNote>No account paired yet.</KNote>
        ) : null}
        {data.paired.length > 0 ? (
          <div className="k-srecs">
            {data.paired.map((p, idx) => (
              <KSettingsRecord key={idx} title={p.label} when={p.when} />
            ))}
          </div>
        ) : null}
        {data.pairForm ? <SettingsSectionForm form={data.pairForm} /> : null}
        {data.unpairForm ? <SettingsSectionForm form={data.unpairForm} /> : null}
        {data.alertsForm && !data.isPrimary ? <SettingsSectionForm form={data.alertsForm} /> : null}
        {data.retryForm && data.retryForm.pendingCount > 0 ? (
          <div data-unsent-replies="">
            <KNotice>
              A reply hasn't reached your phone
              {data.retryForm.details && data.retryForm.details.length > 0 ? `: ${data.retryForm.details.join(" · ")}` : "."}
            </KNotice>
            <PostButton action={data.retryForm.action} variant="tinted" label={`Retry ${data.retryForm.pendingCount} unsent replies`} acts />
          </div>
        ) : null}
        {data.notes.map((n, idx) => (
          <KNote key={idx}>{n}</KNote>
        ))}
      </KSettingsSection>
    </KSettingsShell>
  );
}

export function ChatApprovalConfirmPageView({ view }: { view: Extract<SettingsBrowserView, { kind: "settings-chat-approval" }> }): React.ReactElement {
  return (
    <KSettingsShell group="alerts" title={`Approve from chat in ${view.where}`} sub back="/settings">
      <KSettingsSection id="chat-approval-confirm" title="Confirm chat approvals">
        <HiddenPostForm
          action="/settings/chat-approval/save"
          className="card approve-form"
          hiddenFields={{ nonce: view.nonce, digest: view.digest, scope: view.scope, "full-access": view.fullAccess, "cap-usd": view.capUsd }}
        >
          <p>Your own taps in your paired chat approve plans and merges until you turn this off. It doesn't expire.</p>
          <p className="recap">Limits: {view.limitsWords}.</p>
          <p className="recap">Plans written for you, protected paths, two-person rules and your organisation's policy still open in Toolroll.</p>
          <ReauthProof kind="typed-password" field="token">
            <KField label="Your password">
              {(ids) => (
                <input
                  id={ids.id}
                  aria-describedby={ids.describedBy || undefined}
                  type="password"
                  name="token"
                  autoComplete="current-password"
                  required
                  className="k-input"
                />
              )}
            </KField>
          </ReauthProof>
          <div className="sticky-actions">
            <KButton variant="primary" type="submit" label="Turn on" />
          </div>
        </HiddenPostForm>
        <KNote>
          <a className="k-link" href="/settings">
            Back
          </a>
        </KNote>
      </KSettingsSection>
    </KSettingsShell>
  );
}

export function SkillsPageView({ state }: { state: Extract<SettingsBrowserView, { kind: "settings-skills" }> }): React.ReactElement {
  if (state.mode === "error") {
    return (
      <KSettingsShell group="agents" title="Plug-ins" sub back="/settings/skills">
        <KNotice>{state.errorText ?? "Could not update plug-ins."}</KNotice>
        <KActs>
          <KLinkButton href="/settings/skills" label="Back to Plug-ins" />
        </KActs>
      </KSettingsShell>
    );
  }
  if (state.mode === "revise" && state.revise) {
    const rev = state.revise;
    return (
      <KSettingsShell group="agents" title={`Revise ${rev.name}`} sub back={rev.backHref}>
        {rev.note ? <KNote>{rev.note}</KNote> : null}
        <HiddenPostForm action="/settings/skills/revise" hiddenFields={{ name: rev.name, sha: rev.sha, ...(state.repo ? { repo: state.repo } : {}) }}>
          <KFormRow label="SKILL.md" variant="wide">
            <KTextarea id="skill-revise-content" name="content" defaultValue={rev.content} rows={18} className="k-mono" />
          </KFormRow>
          <KActs>
            <KButton variant="primary" type="submit" label="Save revision" />
            <KLinkButton href={rev.backHref} variant="ghost" label="Cancel" />
          </KActs>
        </HiddenPostForm>
      </KSettingsShell>
    );
  }

  const lib: SkillLibraryViewData = state.library!;
  return (
    <KSettingsShell
      group="agents"
      title="Plug-ins"
      lead={state.projectName ? `Global skills and overrides for ${state.projectName}.` : "Reusable instructions for agents."}
      sub
      back="/settings/agents"
    >
      <SettingsAnswer said={state.said} problem={state.problem} />
      <SettingsProjectPicker action="/settings/skills" projects={state.projects} chosen={state.repo ?? ""} evenOne />

      {state.canManageLibrary ? <KSettingsSection id="plugin-install" title="Install a plug-in">
          <HiddenPostForm action="/settings/skills/library" hiddenFields={{ action: "import-bundle", ...(state.repo ? { repo: state.repo } : {}) }}>
            <KFormRow label="GitHub URL or folder" hint="Only skills are installed. Other plug-in components stay inactive." variant="wide">
              <KInput
                id="bundle-url"
                name="url"
                type="text"
                defaultValue={state.bundleUrl ?? ""}
                required
                placeholder="https://github.com/owner/repo"
                aria-label="GitHub URL or folder"
              />
            </KFormRow>
            <KDisclose summary="Automatic updates"><div className="k-checks">
              <label>
                <input type="checkbox" name="autoUpdate" value="1" defaultChecked />{" "}
                Update clean skills daily
              </label>
            </div></KDisclose>
            <KActs>
              <KButton variant="primary" type="submit" label="Install plug-in" />
            </KActs>
          </HiddenPostForm>
        </KSettingsSection> : null}

      {state.canManageLibrary && RECOMMENDED_PLUGINS.some(one => !lib.bundles.some(b => b.id === one.bundleId)) ? <KSettingsSection id="plugin-recommended" title="Recommended">
          <div className="k-srecs">
            {RECOMMENDED_PLUGINS.filter(one => !lib.bundles.some(b => b.id === one.bundleId)).map(one => (
              <KSettingsRecord
                key={one.name}
                title={one.name}
                sub={<>{one.line} {one.license} · <a className="k-link" href={one.sourceUrl} rel="noreferrer">Source</a></>}
                action={<PostButton action="/settings/skills/library" fields={{ action: "import-bundle", url: one.installUrl, ...(state.repo ? { repo: state.repo } : {}) }} variant="tinted" label="Install" />}
              />
            ))}
          </div>
        </KSettingsSection> : null}

      {lib.bundles.length > 0 ? (
        <KSettingsSection id="skill-bundles" title="Installed plug-ins">
          <div className="k-srecs">
            {lib.bundles.map((b) => (
              <KSettingsRecord
                key={b.id}
                title={`${b.repoLabel}${b.version ? ` · ${b.version}` : ""}`}
                sub={`${b.skillCount} skill${b.skillCount === 1 ? "" : "s"}${b.description ? ` · ${b.description}` : ""}`}
              >
                {b.ignoredParts.length ? <KNote>{b.ignoredParts.map(part => ({ hooks: "Hooks", agents: "Subagents", commands: "Commands", mcp: "Tool servers" })[part]).join(", ")} in this plug-in don't run in Toolroll.</KNote> : null}
                {b.heldUpdate ? <KNotice>Update held · <KCode>{b.heldUpdate.commit.slice(0, 12)}</KCode>. {b.heldUpdate.reasons.join("; ")}</KNotice> : null}
                  {b.heldUpdate && state.canManageLibrary ? <KActs>
                    <PostButton action="/settings/skills/library" fields={{ repo: state.repo ?? "", revision: String(lib.revision), pin: b.pinnedCommit, action: "apply-held", bundle: b.id, held: b.heldUpdate.commit }} variant="tinted" label="Apply held update" />
                    <PostButton action="/settings/skills/library" fields={{ repo: state.repo ?? "", revision: String(lib.revision), pin: b.pinnedCommit, action: "dismiss-held", bundle: b.id }} variant="ghost" label="Dismiss update" />
                  </KActs> : null}
                <KDisclose summary="Source and actions">
                  <KFacts rows={[["Source", b.sourceKind === "github" ? <a href={b.url} rel="noreferrer">{b.url}</a> : b.url], [b.sourceKind === "github" ? "Commit" : "Content", <KCode>{b.pinnedCommit.slice(0, 12)}</KCode>]]} />
                  {state.canManageLibrary ? <KActs>
                    <PostButton action="/settings/skills/library" fields={{ repo: state.repo ?? "", revision: String(lib.revision), pin: b.pinnedCommit, action: "sweep-bundle", bundle: b.id }} variant="tinted" label={b.sourceKind === "local" ? "Reload" : "Update"} />
                    {b.previousCommit ? <PostButton action="/settings/skills/library" fields={{ repo: state.repo ?? "", revision: String(lib.revision), pin: b.pinnedCommit, action: "rollback-bundle", bundle: b.id }} variant="tinted" label="Roll back" /> : null}
                    <PostButton action="/settings/skills/library" fields={{ repo: state.repo ?? "", revision: String(lib.revision), pin: b.pinnedCommit, action: "bundle-auto-update", bundle: b.id, autoUpdate: b.autoUpdate ? "0" : "1" }} variant="tinted" label={b.autoUpdate ? "Pause auto-update" : "Enable auto-update"} />
                    <PostButton action="/settings/skills/library" fields={{ repo: state.repo ?? "", revision: String(lib.revision), pin: b.pinnedCommit, action: "remove-bundle", bundle: b.id }} variant="tinted" label="Remove" />
                  </KActs> : null}
                </KDisclose>
              </KSettingsRecord>
            ))}
          </div>
        </KSettingsSection>
      ) : null}

      <KDisclose summary={`Skills (${lib.skills.length})`}>
      <div id="skills-library">
        {lib.skills.length === 0 ? (
          <KNote>No skills in the global library yet.</KNote>
        ) : (
          <div className="k-srecs">
            {lib.skills.map((sk) => (
              <KSettingsRecord
                key={sk.sha}
                title={
                  <>
                    {sk.name} <KChip word={sk.enabled ? "Enabled" : "Disabled"} tone={sk.enabled ? "done" : ""} />
                  </>
                }
                sub={`${sk.description} · ${sk.source}`}
                action={state.canManageLibrary ?
                  <PostButton action="/settings/skills/library" fields={{ revision: String(lib.revision), repo: state.repo ?? "",
                      action: sk.enabled ? "disable-skill" : "enable-skill",
                      sha: sk.sha,
                      ...(state.repo ? { repo: state.repo } : {}),
                    }} variant="tinted" label={sk.enabled ? "Disable" : "Enable"} /> : null
                }
              />
            ))}
          </div>
        )}

        {state.canManageLibrary ? <KDisclose summary="Add a single skill to all projects">
          <HiddenPostForm
            action="/settings/skills/library"
            hiddenFields={{ action: "import-skill", method: "paste", repo: state.repo ?? "", revision: String(lib.revision) }}
          >
            <KFormRow label="SKILL.md" hint="Added to the global library and enabled across all projects unless opted out." variant="top">
              <KTextarea id="global-skill-content" name="content" rows={6} required maxLength={24576}
                placeholder={"---\nname: code-review\ndescription: Review changes for clarity and bugs.\n---\nWrite your instructions here."} aria-label="Global SKILL.md" />
            </KFormRow>
            <KActs>
              <KButton sm type="submit" label="Add to global library" />
            </KActs>
          </HiddenPostForm>
        </KDisclose> : null}

      </div>
      </KDisclose>

      {state.canManageLibrary && lib.localSync.length > 0 ? (
        <KSettingsSection id="skill-local-sync" title="Local tool sync">
          <div className="k-srecs">
            {lib.localSync.map((ls) => (
              <KSettingsRecord
                key={ls.tool}
                title={ls.label}
                sub={`${ls.targetDir}${ls.lastSynced ? ` · synced ${ls.lastSynced}` : ""}`}
                action={state.canManageLibrary ?
                  <PostButton action="/settings/skills/library" fields={{ revision: String(lib.revision), repo: state.repo ?? "",
                      action: "local-sync",
                      tool: ls.tool,
                      enabled: ls.enabled ? "0" : "1",
                      ...(state.repo ? { repo: state.repo } : {}),
                    }} variant="tinted" label={ls.enabled ? "Turn off" : "Turn on"} /> : null
                }
              />
            ))}
          </div>
        </KSettingsSection>
      ) : null}

      {state.projectSkills == null ? <p>Add a project to manage project-specific skills.</p> : <ProjectSkillsSection data={state.projectSkills} />}
    </KSettingsShell>
  );
}

const terminalLevels = [["off", "Off"], ["watch", "Watch only"], ["control", "Watch and control"]] as const;
const originalChoice = (row: PhoneTerminalGrant) => row.inherited ? "inherit" : row.before;

function TerminalPermission({ initial }: { initial: readonly PhoneTerminalGrant[] }) {
  const [rows, setRows] = useState(initial);
  const all = rows.find(row => row.project === ALL_PROJECTS)!;
  const [level, setLevel] = useState(all.before);
  const wasAway = !!all.approvedRelay && all.previousRelay === all.approvedRelay;
  const [relay, setRelay] = useState(wasAway);
  const [edits, setEdits] = useState<Record<string, Choice>>({});
  const [password, setPassword] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const next = { level, relay: level !== "off" && relay ? all.approvedRelay : null };
  const projects = rows.filter(row => row !== all).map(row => {
    const choice = edits[row.project] ?? originalChoice(row);
    return { row, choice, grant: projectGrant(row, choice, next) };
  });
  const count = projects.filter(item => item.choice !== "inherit").length;
  const wider = widens(all, next) || projects.some(item => widens(item.row, item.grant));
  const changed = level !== all.before || relay !== wasAway || Object.keys(edits).length > 0;
  const control = level === "control" || projects.some(item => item.grant.level === "control");

  function clearProof() {
    setPassword("");
    setError("");
  }
  function reset(row: PhoneTerminalGrant) {
    setLevel(row.before);
    setRelay(!!row.approvedRelay && row.previousRelay === row.approvedRelay);
    setEdits({});
    clearProof();
  }
  async function save(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (saving || !changed) return;
    const body = new URLSearchParams();
    new FormData(event.currentTarget).forEach((value, key) => body.append(key, String(value)));
    setSaving(true);
    clearProof();
    try {
      const response = await fetch("/settings/phone/terminals", { method: "POST", credentials: "same-origin",
        headers: keyed({ accept: "application/json" }), redirect: "error", body });
      const result = await response.json() as { saved?: boolean; rows?: PhoneTerminalGrant[]; error?: string };
      const updated = result.rows?.find(row => row.project === ALL_PROJECTS && row.device === all.device);
      if (response.ok && result.saved && result.rows && updated) {
        setRows(result.rows);
        reset(updated);
      } else setError(result.error ?? "Reload Phone settings to check access.");
    } catch {
      setError("Couldn’t confirm the save. Reload Phone settings to check access.");
    } finally { setSaving(false); }
  }

  return (
    <HiddenPostForm className="phone-terminals" action="/settings/phone/terminals" onSubmit={event => { void save(event); }} hiddenFields={{
      device: all.device, deviceName: all.deviceName, account: all.account, project: all.project, principal: all.principal,
      revision: String(all.revision), before: all.before, previousRelay: all.previousRelay ?? "",
      level, relay: next.relay ?? "", exceptions: JSON.stringify(edits),
    }}>
      <fieldset disabled={saving} aria-label={`Terminals for ${all.deviceName}`}>
        <KFormRow label="Terminals" hint="All projects, including new ones">
          <KSeg label="All projects" current={level} items={terminalLevels.map(([key, label]) => ({ key, label }))}
            onChange={value => {
              setLevel(value as Level);
              if (value === "off") setRelay(false);
              clearProof();
            }} />
        </KFormRow>
        {level !== "off" && all.approvedRelay && (
          <KFormRow variant="inline" label="Use away from home" hint="Works when your phone isn't on the same network.">
            <KSwitch label="Use away from home" on={relay} onChange={on => { setRelay(on); clearProof(); }} />
          </KFormRow>
        )}
        <details className="k-disclose">
          <summary>Exceptions <span>{count || "None"}</span></summary>
          {!projects.length && <KNote>No projects yet.</KNote>}
          {projects.map(({ row, choice, grant }) => (
            <KFormRow key={row.project} label={row.name} hint={level === "off" && grant.level !== "off" && all.approvedRelay
              ? grant.relay === all.approvedRelay ? "Also away from home" : "Same network only" : null}>
              <KSelect aria-label={row.name} items={[["inherit", "Same as all projects"], ...terminalLevels]}
                value={choice} onChange={e => {
                  const updated = { ...edits };
                  if (e.target.value === originalChoice(row)) delete updated[row.project];
                  else updated[row.project] = e.target.value as Choice;
                  setEdits(updated);
                  clearProof();
                }} />
            </KFormRow>
          ))}
        </details>
      </fieldset>
      {control ? <KNote>This phone can run commands on your Mac as you, including outside project folders.</KNote>
        : (level === "watch" || projects.some(item => item.grant.level === "watch")) && <KNote>Terminal output can include secrets.</KNote>}
      {changed && <>
        {wider && !saving && <StepUpField proof="phone-terminal" value={password} onChange={setPassword} />}
        {error && <KNotice>{error}</KNotice>}
        <KActs>
          <KButton label="Cancel" disabled={saving} onClick={() => reset(all)} />
          <KButton type="submit" label="Save" variant="primary" busy={saving && "Saving…"} disabled={saving || (wider && !password)} />
        </KActs>
      </>}
    </HiddenPostForm>
  );
}

export function PhonePageView({ data, said, problem }: { data: PhoneViewData; said: string | null; problem: string | null }): React.ReactElement {
  const [livePairing, setLivePairing] = useState(data.pair?.live ?? null);

  useEffect(() => {
    const initial = data.pair?.live;
    if (!initial) return;
    let cancelled = false;
    const id = setInterval(() => {
      void fetch(`/settings/phone/pairings/${encodeURIComponent(initial.pairSessionId)}`, {
        credentials: "same-origin",
        cache: "no-store",
        headers: { accept: "application/json" },
      })
        .then((r) => {
          if (r.status === 404) { window.location.replace("/settings/phone#phone-pair"); return null; }
          return r.ok ? r.json() : null;
        })
        .then(
          (
            v: { status?: string; confirmCode?: string | null; deviceName?: string | null; expiresAtMs?: number; } | null,
          ) => {
            if (cancelled || !v || !v.status) return;
            if (!["awaiting_scan", "awaiting_ready", "awaiting_confirm", "confirming", "finishing"].includes(v.status)) {
              window.location.replace("/settings/phone#phone-pair");
              return;
            }
            setLivePairing((prev) =>
              prev
                ? { ...prev, status: v.status!, confirmCode: v.confirmCode ?? null, deviceName: v.deviceName ?? null }
                : null,
            );
          },
        )
        .catch(() => {});
    }, 1000);
    return () => { cancelled = true; clearInterval(id); };
  }, [data.pair?.live?.pairSessionId]);

  useEffect(() => {
    if (!data.passkeys.lastStepSaid) return;
    const id = setInterval(() => {
      window.location.reload();
    }, 3000);
    return () => clearInterval(id);
  }, [data.passkeys.lastStepSaid]);

  const code = livePairing?.confirmCode ?? "";
  const spoken = code
    .split("-")
    .map((half) => half.split("").join(" "))
    .join(", ");

  return (
    <KSettingsShell group="access" title="Phone" lead="The Toolroll iPhone app: what needs you, in your pocket." sub back="/settings/access">
      <SettingsAnswer said={said} problem={problem} />

      <KSettingsSection
        id="phone-access"
        title="iPhone app"
        state={data.on ? " · On" : " · Off"}
        lead={
          data.on
            ? "Your paired iPhone can see what needs you, read plans, steps and changes, watch agents work, and approve with a passkey."
            : "Let the Toolroll iPhone app see your work. Nothing is shared until you pair a phone."
        }
      >
        <KNote>
          The iPhone app isn't on the App Store yet.{" "}
          <a className="k-link" href={data.notOnStoreUrl}>
            How to install it
          </a>
        </KNote>

        {!data.passworded ? (
          <>
            <p className="k-notice info">Set a password to pair a phone. Pairing and removing phones ask for it, so only you can do them.</p>
            <KActs>
              <KLinkButton variant="primary" sm href="/password/set?next=%2Fsettings%2Fphone" label="Set a password" />
            </KActs>
          </>
        ) : (
          <>
            {data.accessProblems.map((p, idx) => (
              <KNotice key={idx}>{p}</KNotice>
            ))}
            {data.hostedApprovalStaleText ? <KNotice>{data.hostedApprovalStaleText}</KNotice> : null}

            {data.directSummary ? (
              <KSettingsRecord
                title={data.directSummary.title}
                sub={
                  data.directSummary.failed ? (
                    <>
                      <KNotice>
                        Phones can't connect to {data.thisMac} directly.{" "}{data.directSummary.failed.what}: {data.directSummary.failed.error}.
                      </KNotice>
                      {data.directSummary.failed.portCommand ? (
                        <KNote>
                          {data.directSummary.failed.hostedWorks ? "Connecting from anywhere still works. To connect directly, quit" : "Quit"}{" "}the app using that port, or start Toolroll with{" "}<KCode>{data.directSummary.failed.portCommand}</KCode>.
                        </KNote>
                      ) : data.directSummary.failed.hostedWorks ? (
                        <KNote>Connecting from anywhere still works.</KNote>
                      ) : null}
                    </>
                  ) : (
                    <>
                      <span>Direct, no relay: on the same Wi-Fi, or anywhere over Tailscale when your phone has it too.</span>
                      {data.directSummary.addresses && data.directSummary.addresses.length > 0 ? (
                        <ul className="k-phone-addrs">
                          {data.directSummary.addresses.map((a, idx) => (
                            <li key={idx}>
                              <span className="k-phone-addr-k">{a.label}</span>
                              <KCode>{a.address}</KCode>
                            </li>
                          ))}
                        </ul>
                      ) : data.directSummary.noAddressText ? (
                        <KNote>{data.directSummary.noAddressText}</KNote>
                      ) : null}
                      {data.directSummary.tailscaleNotFound ? (
                        <span className="k-phone-line">
                          Tailscale: not found on {data.thisMac}. Optional —{" "}
                          <a className="k-link" href="https://tailscale.com/download">
                            get Tailscale
                          </a>{" "}
                          to connect directly from anywhere.
                        </span>
                      ) : null}
                      <span className="k-phone-line">{data.directSummary.firewallText}</span>
                    </>
                  )
                }
              />
            ) : null}

            {data.hostedSummary ? (
              <KSettingsRecord
                title="Anywhere else"
                sub={
                  data.hostedSummary.offText ? (
                    data.hostedSummary.offText
                  ) : (
                    <>
                      <span>
                        Through <KCode>{data.hostedSummary.host}</KCode>, {data.hostedSummary.runBy}. End-to-end encrypted: the relay sees when your phone and {data.thisMac}{" "}connect, never what they send. {data.hostedSummary.statusWords}
                      </span>
                      {data.hostedSummary.superseded ? (
                        <KNotice>
                          Another Toolroll with this workspace's keys is connected to the relay. Phones connecting from anywhere reach that one; stop it, or
                          turn off connecting from anywhere on one of them.
                        </KNotice>
                      ) : null}
                    </>
                  )
                }
              />
            ) : null}

            {!data.operator ? (
              <KNote>{data.on ? "Whoever runs this Toolroll turned phone access on." : "Ask whoever runs this Toolroll to turn on phone access."}</KNote>
            ) : data.on ? (
              <>
                {data.hostedHost !== null ? (
                  <SettingsSectionForm
                    form={{
                      id: "phone-hosted-form",
                      proof: data.hostedEnabled ? "phone-access-off" : "phone-access",
                      action: "/settings/phone/access",
                      native: true,
                      hidden: { act: data.hostedEnabled ? "hosted-off" : "hosted-on" },
                      save: {
                        label: data.hostedEnabled ? "Stop connecting from anywhere" : `Connect from anywhere through ${data.hostedHost}`,
                        variant: "tinted",
                      },
                      confirm: data.hostedEnabled ? "Stop connecting from anywhere" : "Connect from anywhere",
                      fields: [],
                    }}
                  />
                ) : null}
                <SettingsSectionForm
                  form={{
                    id: "phone-access-form",
                    proof: "phone-access-off",
                    action: "/settings/phone/access",
                    native: true,
                    hidden: { act: "off" },
                    save: { label: "Turn off phone access", variant: "danger" },
                    confirm: "Turn off phone access",
                    note: "Paired phones stay paired but can't connect until you turn it back on.",
                    fields: [],
                  }}
                />
              </>
            ) : (
              <SettingsSectionForm
                form={{
                  id: "phone-access-form",
                  proof: "phone-access",
                  action: "/settings/phone/access",
                  native: true,
                  hidden: { act: "on" },
                  save: { label: "Turn on phone access", variant: "primary" },
                  confirm: "Turn on phone access",
                  note: `Your phone connects straight to ${data.thisMac} on the same Wi-Fi (or over Tailscale).`,
                  fields: data.hostedHost
                    ? [
                        {
                          kind: "checkboxes",
                          name: "hosted",
                          label: "Relay",
                          items: [
                            {
                              value: "1",
                              label: `Also connect from anywhere through ${data.hostedHost}`,
                              checked: true,
                              sub: `Through ${data.hostedHost}, ${data.hostedHost === "relay.toolroll.dev" ? "run by Toolroll" : "the relay this Toolroll is set up to use (TOOLROLL_RELAY_URL)"}. It's end-to-end encrypted: the relay sees when your phone and ${data.thisMac} connect, never what they send, and it can't act for you.`,
                            },
                          ],
                        },
                      ]
                    : [
                        {
                          kind: "note",
                          text: `Connecting from anywhere is off on ${data.thisMac} (TOOLROLL_RELAY_URL=off).`,
                        },
                      ],
                }}
              />
            )}
          </>
        )}
      </KSettingsSection>

      {data.pair ? (
        <KSettingsSection id="phone-pair" title="Pair an iPhone">
          {livePairing ? (
            (() => {
              const activeView =
                livePairing.status === "awaiting_confirm"
                  ? "code"
                  : livePairing.status === "confirming"
                    ? "confirming"
                    : livePairing.status === "finishing"
                      ? "finishing"
                      : "waiting";
              return (
                <div
                  id="phone-pairing"
                  className="k-phone-pairing"
                  data-pairing={livePairing.pairSessionId}
                  data-left-ms={String(livePairing.leftMs)}
                  data-shown={activeView}
                >
                  {activeView !== "code" ? (
                    <noscript>
                      <meta httpEquiv="refresh" content="5" />
                    </noscript>
                  ) : null}
                  <div data-view="waiting" hidden={activeView !== "waiting"}>
                    <p className="k-phone-wait" role="status">
                      {livePairing.status === "awaiting_ready" ? "Waiting for your iPhone…" : "Waiting for your iPhone to scan the code…"}
                    </p>
                    <KNote>The QR code is shown only once. If you closed it before scanning, cancel and pair again.</KNote>
                    <KActs>
                      <PostButton action="/settings/phone/cancel" fields={{ pairing: livePairing.pairSessionId }} variant="tinted" label="Cancel" />
                    </KActs>
                  </div>
                  <div data-view="code" hidden={activeView !== "code"}>
                    <KNote data-phone-device="">
                      {livePairing.deviceName && livePairing.deviceName.trim() !== "" && livePairing.deviceName !== "iPhone"
                        ? `“${livePairing.deviceName}” should be showing this code:`
                        : "Your iPhone should be showing this code:"}
                    </KNote>
                    <p className="k-phone-code">
                      <span aria-hidden="true" data-phone-code="">
                        {code}
                      </span>
                      <span className="k-sr" data-phone-code-spoken="">
                        {spoken}
                      </span>
                    </p>
                    <KNote>Only confirm if your iPhone shows exactly this code. If it doesn't, cancel: someone else may have scanned your QR code.</KNote>
                    <KActs>
                      <PostButton action="/settings/phone/confirm" fields={{
                          pairing: livePairing.pairSessionId,
                          ...(livePairing.setsUpApprovals ? { setup: "1" } : {}),
                        }} variant="primary" label="Codes match — pair" />
                      <PostButton action="/settings/phone/cancel" fields={{ pairing: livePairing.pairSessionId }} variant="tinted" label="Cancel" />
                    </KActs>
                    {livePairing.setsUpApprovals ? (
                      <KNote>Confirming also lets this iPhone set up its passkey for approvals in the next 5 minutes.</KNote>
                    ) : null}
                  </div>
                  <div data-view="confirming" hidden={activeView !== "confirming"}>
                    <p className="k-phone-wait" role="status">
                      Saving the pairing…
                    </p>
                  </div>
                  <div data-view="finishing" hidden={activeView !== "finishing"}>
                    <p className="k-phone-wait" role="status">
                      Finishing on the iPhone…
                    </p>
                    <KNote>Keep the Toolroll app open until it says it's paired.</KNote>
                  </div>
                </div>
              );
            })()
          ) : (
            <>
              {data.pair.outcome ? (
                data.pair.outcome.tone === "info" ? (
                  <p className="k-notice info">{data.pair.outcome.text}</p>
                ) : (
                  <KNotice>{data.pair.outcome.text}</KNotice>
                )
              ) : null}
              {data.pair.lastStepWait ? (
                <div id="phone-passkey-wait">
                  <p className="k-notice info">Last step: on your iPhone, confirm with Face ID or your passcode to turn on approvals.</p>
                </div>
              ) : null}
              {data.pair.reachable ? (
                <SettingsSectionForm
                  form={{
                    id: "phone-pair-form",
                    proof: "phone-pair",
                    action: "/settings/phone/pair",
                    native: true,
                    save: { label: "Pair an iPhone", variant: "primary" },
                    confirm: "Pair an iPhone with Toolroll",
                    note: "You'll get a QR code to scan with the Toolroll app. It works once, for 5 minutes.",
                    fields: [],
                  }}
                />
              ) : data.pair.whyNotReachable ? (
                <KNote>{data.pair.whyNotReachable}</KNote>
              ) : null}
            </>
          )}
        </KSettingsSection>
      ) : null}

      {data.devices.showSection ? (
        <KSettingsSection id="phone-devices" title="Your phones" state={data.devices.current.length === 0 ? " · None" : ` · ${data.devices.current.length}`}>
          {data.devices.current.length === 0 ? (
            <KNote>No phones are paired.</KNote>
          ) : (
            <div className="k-srecs">
              {data.devices.current.map((phone) => (
                <KSettingsRecord key={phone.deviceId} data-phone={phone.deviceId} data-phone-state={phone.state} title={phone.name} sub={phone.sub}>
                  {phone.terminalGrants?.length ? (
                    <TerminalPermission key={phone.terminalGrants[0]?.principal} initial={phone.terminalGrants} />
                  ) : null}
                  <KDisclose summary="Rename">
                    <HiddenPostForm action="/settings/phone/rename" hiddenFields={{ device: phone.deviceId }}>
                      <KFormRow label={`New name for ${phone.name}`}>
                        <KInput name="name" defaultValue={phone.name} maxLength={48} required autoComplete="off" spellCheck={false} />
                      </KFormRow>
                      <KActs>
                        <KButton type="submit" sm label="Save name" />
                      </KActs>
                    </HiddenPostForm>
                  </KDisclose>
                  <SettingsSectionForm
                    form={{
                      id: `phone-approvals-${phone.deviceId}`,
                      proof: "phone-approvals",
                      action: "/settings/phone/approvals",
                      hidden: { device: phone.deviceId },
                      native: true,
                      save: { label: "Save", variant: "tinted" },
                      confirm: `Change approvals on ${phone.name}`,
                      fields: [
                        {
                          kind: "select",
                          name: "minutes",
                          label: `Approvals on ${phone.name}`,
                          current: String(phone.minutes),
                          items: phone.minuteChoices,
                        },
                      ],
                    }}
                  />
                  <SettingsSectionForm
                    form={{
                      id: `phone-remove-${phone.deviceId}`,
                      proof: "phone-remove",
                      action: "/settings/phone/remove",
                      hidden: { device: phone.deviceId },
                      save: { label: "Remove", variant: "danger" },
                      confirm: `Remove ${phone.name}`,
                      fields: [],
                    }}
                  />
                </KSettingsRecord>
              ))}
            </div>
          )}
          {data.devices.retired.length > 0 ? (
            <>
              <h3 className="k-phone-sub">Removed or signed out in the last 30 days</h3>
              <div className="k-srecs">
                {data.devices.retired.map((phone) => (
                  <KSettingsRecord
                    key={phone.deviceId}
                    data-phone={phone.deviceId}
                    data-phone-state="retired"
                    title={<span className="k-muted">{phone.name}</span>}
                    sub={phone.sub}
                  />
                ))}
              </div>
            </>
          ) : null}
        </KSettingsSection>
      ) : null}

      {data.passkeys.showSection ? (
        <KSettingsSection
          id="phone-passkeys"
          title="Passkey approvals"
          state={` · ${data.passkeys.stateText}`}
          lead="Approve plans, accept results, land and ship from your paired iPhone. Each one is confirmed with a passkey and checked on this Mac."
        >
          {data.passkeys.enrollmentOpen ? (
            data.passkeys.active.length === 0 ? (
              data.passkeys.lastStepSaid ? null : (
                <div id="phone-passkey-wait">
                  <p className="k-notice info">Last step: on your iPhone, confirm with Face ID or your passcode to turn on approvals.</p>
                </div>
              )
            ) : (
              <p className="k-notice info">
                Set up is open for 5 minutes. On your paired iPhone, open Settings → Passkey approvals and tap Add another passkey.
              </p>
            )
          ) : data.passkeys.canEnable ? (
            <SettingsSectionForm
              form={{
                id: "phone-passkey-enable-form",
                proof: "phone-passkey-enable",
                action: "/settings/phone/passkey/enable",
                native: true,
                save: { label: data.passkeys.enableLabel, variant: "tinted" },
                confirm: "Set up a passkey on iPhone",
                note: "Gives your paired iPhone 5 minutes to register a passkey for this workspace.",
                fields: [],
              }}
            />
          ) : null}

          {data.passkeys.active.length === 0 ? (
            <KNote>No passkeys registered yet.</KNote>
          ) : (
            <div className="k-srecs">
              {data.passkeys.active.map((pk) => (
                <KSettingsRecord key={pk.credentialId} data-passkey={pk.credentialId} title={pk.label} sub={pk.sub}>
                  <SettingsSectionForm
                    form={{
                      id: `passkey-revoke-${pk.credentialId.slice(0, 12)}`,
                      proof: "phone-passkey-revoke",
                      action: "/settings/phone/passkey/revoke",
                      hidden: { credential: pk.credentialId },
                      save: { label: "Revoke passkey", variant: "danger" },
                      confirm: `Revoke passkey ${pk.label}`,
                      fields: [],
                    }}
                  />
                </KSettingsRecord>
              ))}
            </div>
          )}

          {data.operator ? (
            <KSettingsRecord title="Passkey prompt" sub={data.passkeys.promptText}>
              <SettingsSectionForm
                form={{
                  id: "phone-passkey-window-form",
                  proof: "phone-passkey-window",
                  action: "/settings/phone/passkey/window",
                  native: true,
                  save: { label: "Save", variant: "tinted" },
                  confirm: "Change the passkey prompt",
                  note: "Shipping, landing, protected work and exceptions always ask. Opening the app and confirming with your passkey unlocks approvals for this window.",
                  fields: [
                    {
                      kind: "select",
                      name: "window",
                      label: "Passkey prompt",
                      current: String(data.passkeys.windowMinutes),
                      items: data.passkeys.windowChoices,
                    },
                  ],
                }}
              />
            </KSettingsRecord>
          ) : (
            <KSettingsRecord title="Passkey prompt" sub={`${data.passkeys.promptText} · Whoever runs this Toolroll sets this.`}>
              <KNote>
                Shipping, landing, protected work and exceptions always ask. Opening the app and confirming with your passkey unlocks approvals for this window.
              </KNote>
            </KSettingsRecord>
          )}
        </KSettingsSection>
      ) : null}
    </KSettingsShell>
  );
}

export function CapsView({ data }: { data: CapsViewData }): React.ReactElement {
  if (data.noProject) {
    return (
      <KSettingsShell group="approval" title="Requirements" sub back="/settings/approval">
        <KNote>
          Open a project to see its requirements:{" "}
          <a className="k-link" href="/projects">
            Projects
          </a>
          .
        </KNote>
      </KSettingsShell>
    );
  }
  return (
    <KSettingsShell
      group="approval"
      title="Requirements"
      lead="Tools and credentials builds need. Each is checked on the builder before any build spends money; values never leave your computer."
      sub
      back="/settings/approval"
    >
      <KSettingsSection id="recorded" title="Recorded">
        {data.recorded.length === 0 ? (
          <KNote>Nothing recorded.</KNote>
        ) : (
          <div className="k-srecs">
            {data.recorded.map((cap, idx) => (
              <KSettingsRecord key={idx} title={<span className="k-mono">{cap.key}</span>} sub={cap.detail} />
            ))}
          </div>
        )}
      </KSettingsSection>

      <KSettingsSection id="missing" title="Missing" lead="Ranked by what filling them frees.">
        {data.missing.length === 0 ? (
          <KNote>Nothing missing. Everything recorded is verified.</KNote>
        ) : (
          <div className="k-srecs">
            {data.missing.map((gap, idx) => (
              <KSettingsRecord
                key={idx}
                title={
                  <>
                    <span className="k-mono">{gap.key}</span> <KChip word={gap.state} />
                  </>
                }
                sub={gap.sub}
              >
                <KDisclose summary="How to check and fill">
                  <KFacts rows={[["Check", <KCode>{gap.verify}</KCode>], ["How to fill it", gap.instructions]]} />
                </KDisclose>
              </KSettingsRecord>
            ))}
          </div>
        )}
      </KSettingsSection>
      <KNote>Read-only here: the checks are shell commands you wrote, and a web button that runs them would need its own security review.</KNote>
    </KSettingsShell>
  );
}
