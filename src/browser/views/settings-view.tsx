import React from "react";
import { SettingsNavContext } from "../ui/kit/index.js";
import { PeopleView, SessionsView } from "./people-view.js";
import { PasskeysView } from "./passkeys-view.js";
import { SettingsHomeView } from "./settings-home-view.js";
import { SpendView } from "./spend-view.js";
import {
  ApprovalPageView,
  CapsView,
  ChatAppPageView,
  ChatApprovalConfirmPageView,
  ControlPageView,
  KnowledgePageView,
  LeadPageView,
  LearningPageView,
  ModeConfirmView,
  ModePageReactView,
  ModelsPageView,
  PhonePageView,
  ProjectPickerPageView,
  ProjectSettingsPageView,
  SettingsAreaPageView,
  SkillsPageView,
  ToolsPageView,
  UpdatesPageView,
} from "./settings-pages-view.js";
import type { SettingsBrowserView } from "./settings-types.js";
import { StandingDirectionsSection } from "./standing-directions-section.js";

export { StandingDirectionsSection };

/** Top-level Settings / People / Phone / Sessions / Caps React view dispatcher. */
export function SettingsView({ view }: { view: SettingsBrowserView }): React.ReactElement {
  if (view.kind === "settings-home") return <SettingsHomeView group={view.group} facts={view.facts} />;
  return <SettingsNavContext.Provider value={view.nav ?? "basic"}>{settingsPage(view)}</SettingsNavContext.Provider>;
}

function settingsPage(view: Exclude<SettingsBrowserView, { kind: "settings-home" }>): React.ReactElement {
  switch (view.kind) {
    case "settings-area":
      return <SettingsAreaPageView view={view} />;
    case "settings-spend":
      return <SpendView view={view.view} said={view.said} problem={view.problem} />;
    case "settings-mode":
      return <ModePageReactView view={view.view} />;
    case "settings-mode-confirm":
      return <ModeConfirmView view={view} />;
    case "settings-control":
      return <ControlPageView view={view} />;
    case "settings-models":
      return (
        <ModelsPageView
          view={view.view}
          projects={view.projects}
          repo={view.repo}
          providerKeys={view.providerKeys}
          openrouter={view.openrouter}
          advancedOn={view.advancedOn}
          said={view.said}
          problem={view.problem}
        />
      );
    case "settings-tools":
      return <ToolsPageView view={view.view} projects={view.projects} canManage={view.canManage ?? true} said={view.said} problem={view.problem} />;
    case "settings-project":
      return (
        <ProjectSettingsPageView
          mode={view.mode}
          deleteProblem={view.deleteProblem}
          view={view.view}
          projects={view.projects}
          networkRequest={view.networkRequest}
          canRemove={view.canRemove}
          advancedOn={view.advancedOn}
          sandboxEngineWords={view.sandboxEngineWords}
          fallbackLines={view.fallbackLines}
          flexibleSummary={view.flexibleSummary}
          missingSignInHosts={view.missingSignInHosts}
          said={view.said}
          problem={view.problem}
        />
      );
    case "settings-project-picker":
      return <ProjectPickerPageView title={view.title} lead={view.lead} action={view.action} projects={view.projects} />;
    case "settings-approval":
      return (
        <ApprovalPageView
          fast={view.fast}
          facts={view.facts}
          projects={view.projects}
          chosen={view.chosen}
          rules={view.rules}
          release={view.release}
          computer={view.computer ?? null}
          autoFinish={view.autoFinish ?? null}
          mode={view.mode}
          advanced={view.advanced}
          said={view.said}
          problem={view.problem}
        />
      );
    case "settings-updates":
      return <UpdatesPageView view={view.view} said={view.said} problem={view.problem} />;
    case "settings-knowledge":
      return <KnowledgePageView state={view} />;
    case "settings-learning":
      return <LearningPageView state={view} />;
    case "settings-lead":
      return <LeadPageView data={view.data} said={view.said} problem={view.problem} />;
    case "settings-chat-app":
      return <ChatAppPageView data={view.data} said={view.said} problem={view.problem} />;
    case "settings-chat-approval":
      return <ChatApprovalConfirmPageView view={view} />;
    case "settings-skills":
      return <SkillsPageView state={view} />;
    case "settings-phone":
      return <PhonePageView data={view.data} said={view.said} problem={view.problem} />;
    case "settings-passkeys":
      return <PasskeysView data={view.data} said={view.said} problem={view.problem} />;
    case "settings-sessions":
      return <SessionsView data={view.data} said={view.said} problem={view.problem} />;
    case "people":
      return <PeopleView view={view} />;
    case "caps":
      return <CapsView data={view.data} />;
  }
}
