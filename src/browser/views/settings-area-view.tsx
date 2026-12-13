import type { ComponentType, ReactElement } from "react";
import type { Gallery } from "../../appearance.js";
import { KNotice, KSettingsShell } from "../ui/kit/index.js";
import { SettingsAnswer, SettingsSectionBlockView } from "./settings-form.js";
import type { SettingsBrowserView } from "./settings-types.js";

export function SettingsAreaPageView({ view, Picker }: {
  view: Extract<SettingsBrowserView, { kind: "settings-area" }>;
  Picker?: ComponentType<{ gallery: Gallery }>;
}): ReactElement {
  const askedJump = view.askedSection ? view.jump.find((j) => j.id === view.askedSection) : undefined;
  return (
    <KSettingsShell
      group={view.group}
      title={view.title}
      {...(view.lead !== undefined ? { lead: view.lead } : {})}
      sub={view.back !== undefined}
      {...(view.back !== undefined ? { back: view.back } : {})}
    >
      <SettingsAnswer said={view.said} problem={view.problem} />
      {view.extraNotice ? <KNotice>{view.extraNotice}</KNotice> : null}
      {askedJump ? (
        <p className="k-note">
          <a className="k-link" href={`#${askedJump.id}`}>
            Jump to {askedJump.title}
          </a>
        </p>
      ) : null}
      {view.jump.length > 1 ? (
        <nav className="k-sjump" aria-label="Sections">
          {view.jump.map((j) => (
            <a key={j.id} className={`k-sjump-item${view.askedSection === j.id ? " is-active" : ""}`} href={`#${j.id}`}>
              <span>{j.title}</span>
              {j.state ? <span className="k-muted">{j.state}</span> : null}
            </a>
          ))}
        </nav>
      ) : null}
      {view.sections.map((section) => (
        <SettingsSectionBlockView key={section.id} section={section} asked={view.askedSection === section.id}>
          {section.gallery && Picker && <Picker gallery={section.gallery} />}
        </SettingsSectionBlockView>
      ))}
    </KSettingsShell>
  );
}
