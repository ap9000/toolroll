import type { ProjectSettingsView } from "../../settings-data.js";
import { alwaysAsks, displayName } from "../direct-chat/turbo-api.js";
import { KButton, KDisclose, KFormRow, KNote, KSwitch } from "../ui/kit/index.js";
import { HiddenPostForm, KSettingsSection, SettingsSectionForm } from "./settings-form.js";

const reminder = "Always asks before " + alwaysAsks.toLowerCase();
const otherPermissions = "Claude also asks about project tools, pushes, merges, publishing, deployments, changes to Git, hooks or agent settings and steps Toolroll can’t verify.";
const projectCode = "Tests and builds run project code.";
const agentPermissions = "Other agents run without asking. Claude asks separately in Terminal.";
type Settings = NonNullable<ProjectSettingsView["turbo"]>;

export function TurboSettings({ repo, turbo }: { repo: string; turbo: Settings }) {
  const action = "/settings/project/turbo";
  const { scopes, enabled, pausedBy, canChange } = turbo;
  function toggle(scope?: Settings["scopes"][number]) {
    const id = "turbo-" + (scope?.id ?? "mode");
    const on = scope?.enabled ?? enabled;
    const label = scope?.label ?? "Approve routine steps automatically";
    const row = <KFormRow label={label} variant="inline" hint={scope ? undefined :
      "Applies to Claude chats in this project."}>
      <KSwitch label={label} on={on} disabled={!canChange}
        onChange={() => (document.getElementById(id) as HTMLFormElement | null)?.requestSubmit()} />
    </KFormRow>;
    if (!canChange) return <div key={id}>{row}</div>;
    const hidden = { repo, action: scope ? "scopes" : enabled ? "off" : "on", version: String(turbo.version) };
    const selected = scopes.filter(s => s === scope ? !on : s.enabled);
    const fields = selected.map(s => <input key={s.id} type="hidden" name="scope" value={s.id} />);
    if (scope && on) return <HiddenPostForm key={id} id={id} action={action} hiddenFields={hidden}>
      {row}{fields}
    </HiddenPostForm>;
    const labels = selected.map(s => s.label).join(", ");
    const confirm = scope ? `Approve “${label}” automatically from the next step.${scope.id === "checks" ? " " + projectCode : ""}`
      : enabled ? "Turn off Turbo mode from the next message. Claude will use its usual permissions."
      : `Turn on Turbo mode from the next message. ${labels ? "Allow " + labels + "." : "No routine steps selected."} ${reminder} ${projectCode} ${agentPermissions}`;
    return <SettingsSectionForm key={id} form={{ id, action, hidden, proof: "project-turbo", confirm, save: null, fields: [] }}>
      {row}{hidden.action !== "off" && fields}
    </SettingsSectionForm>;
  }
  return <KSettingsSection id="turbo" title="Turbo mode">
    {toggle()}
    {enabled && pausedBy !== null && <KFormRow label={`Paused by ${displayName(pausedBy)}`} variant="inline">
      {canChange && <HiddenPostForm action={action} hiddenFields={{ repo, action: "resume", version: String(turbo.version) }}>
        <KButton type="submit" label="Resume" />
      </HiddenPostForm>}
    </KFormRow>}
    {enabled && <>
      <div className="turbo-scopes" role="group" aria-label="Routine steps">
        {scopes.map(scope => toggle(scope))}
        {!scopes.some(scope => scope.enabled) && <KNote>No routine steps selected.</KNote>}
      </div>
      <KNote>{reminder}</KNote>
      <KDisclose summary="Other permissions">
        <KNote>{otherPermissions}</KNote>
        <KNote>{projectCode} {agentPermissions}</KNote>
      </KDisclose>
    </>}
  </KSettingsSection>;
}
