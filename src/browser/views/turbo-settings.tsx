import type { ProjectSettingsView } from "../../settings-data.js";
import { KButton, KFormRow, KNote, KSwitch } from "../ui/kit/index.js";
import { HiddenPostForm, KSettingsSection, SettingsSectionForm } from "./settings-form.js";

const alwaysAsks = "deleting work, sending anything off this computer, installs, and touching secrets or files outside this chat.";
const displayName = (name: string) => name.charAt(0).toUpperCase() + name.slice(1);
type Settings = NonNullable<ProjectSettingsView["turbo"]>;

export function TurboSettings({ repo, turbo }: { repo: string; turbo: Settings }) {
  const action = "/settings/project/turbo";
  const { scopes, enabled, pausedBy, canChange } = turbo;
  function toggle(scope?: Settings["scopes"][number]) {
    const id = "turbo-" + (scope?.id ?? "mode");
    const on = scope?.enabled ?? enabled;
    const label = scope?.label ?? "Approve routine steps automatically";
    const row = <KFormRow label={label} variant="inline" hint={scope ? undefined :
      "Routine steps in this project's Claude chats run on their own. Risky ones always ask you first."}>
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
    const confirm = scope ? `Approve “${label}” automatically from the next step.`
      : enabled ? "Turn off Turbo mode from the next message. Claude will use its usual permissions."
      : `Turn on Turbo mode from the next message. ${labels ? "Allow " + labels + "." : "No routine steps selected."} Always asks before ${alwaysAsks} Other agents are unchanged. Claude asks separately in Terminal.`;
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
    {enabled && scopes.map(scope => toggle(scope))}
    {enabled && <KNote>Always asks before {alwaysAsks}</KNote>}
  </KSettingsSection>;
}
