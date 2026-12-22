import { useContext, useState } from "react";
import type { ProjectSettingsView } from "../../settings-data.js";
import { alwaysAsksInline, changeChat, chatThreads, displayName } from "../direct-chat/turbo-api.js";
import { FormToken } from "../ui/index.js";
import { KButton, KFormRow, KNote, KNotice, KSwitch } from "../ui/kit/index.js";
import { HiddenPostForm, KSettingsSection, SettingsSectionForm } from "./settings-form.js";

type Settings = NonNullable<ProjectSettingsView["turbo"]>;

function Resume({ repo }: { repo: string }) {
  const csrf = useContext(FormToken);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  async function resume() {
    setBusy(true);
    setProblem("");
    try {
      // The server filters by full repository path. Never match a project by its display name.
      const [thread] = await chatThreads(repo);
      if (!thread) {
        setProblem("Open a Claude chat in this project to resume Turbo mode.");
        return;
      }
      const result = await changeChat(thread.id, csrf, { action: "resume" });
      if (!result) window.location.reload();
      else setProblem(result.message);
    } catch {
      setProblem("Couldn’t load this project’s chats. Try again.");
    } finally {
      setBusy(false);
    }
  }
  return <>
    <KButton label="Resume" busy={busy && "Resuming…"} disabled={busy} onClick={() => void resume()} />
    {problem && <KNotice>{problem}</KNotice>}
  </>;
}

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
      : `Turn on Turbo mode from the next message. ${labels ? "Allow " + labels + "." : "No routine steps selected."} Always asks before ${alwaysAsksInline} Other agents are unchanged. Claude asks separately in Terminal.`;
    return <SettingsSectionForm key={id} form={{ id, action, hidden, proof: "project-turbo", confirm, save: null, fields: [] }}>
      {row}{hidden.action !== "off" && fields}
    </SettingsSectionForm>;
  }
  return <KSettingsSection id="turbo" title="Turbo mode">
    {toggle()}
    {enabled && pausedBy !== null && <KFormRow label={`Paused by ${displayName(pausedBy)}`} variant="inline">
      {canChange && <Resume repo={repo} />}
    </KFormRow>}
    {enabled && scopes.map(scope => toggle(scope))}
    {enabled && <KNote>Always asks before {alwaysAsksInline}</KNote>}
  </KSettingsSection>;
}
