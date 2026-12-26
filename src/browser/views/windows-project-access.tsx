import React from "react";
import type { CheckAccess } from "../../check-access.js";
import type { ProjectSettingsView } from "../../settings-data.js";
import type { NetworkRequestData } from "./settings-types.js";
import { KDisclose, KFormRow, KNote, KSwitchInput, KTextarea } from "../ui/kit/index.js";
import { KCode, KSettingsSection, SettingsSectionForm } from "./settings-form.js";

const PROJECT_SCOPED = "Only new tasks use this setting.";
const CHECK_ACCESS_WARN: Readonly<Record<Exclude<CheckAccess, "sandboxed">, string>> = {
  "sign-ins":
    "This project's checks can read your Claude, Codex and GitHub sign-ins, even where the project hides your home folder's files from builds. Its tests could use or send those credentials anywhere its network setting allows. Only choose this for projects you trust.",
  unsandboxed:
    "This project's checks get your full access to this machine and to Toolroll itself, including its database and every sign-in. Only for a project whose checks must create sandboxes themselves, such as Toolroll's own.",
};


/** Windows still has the provider profile and the operator’s unconfined option. */
export function WindowsProjectAccess({ view, networkRequest, missingSignInHosts }: {
  view: ProjectSettingsView;
  networkRequest: NetworkRequestData | null;
  missingSignInHosts: readonly string[];
}): React.ReactElement {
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
                    "Use the regular check settings.",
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

  return (
    <>
      {netSetting ? (
        <KSettingsSection
          id="network"
          title="Network"
          state={netSetting.mode === "open" ? " · Open" : undefined}
          lead={netSetting.mode === "open" ? undefined : <>Additional hosts in this profile <KCode>{netSetting.hosts.join(", ") || "None"}</KCode></>}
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
            Codex's own command sandbox runs offline unless the network is Open with Full access. Install dependencies in Worktree setup.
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
                  label="Local services"
                  hint="Includes test servers and other programs listening on this computer."
                  variant="inline"
                >
                  <KSwitchInput
                    id="network-local"
                    name="local"
                    label="Allowed"
                    defaultChecked={netSetting.loopback === "any"}
                    value="any"
                    aria-label="Builds may reach local services"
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
                    aria-label="Allow any host"
                  />
                </KFormRow>
                <KNote>Idle tasks need fresh approval. Running tasks keep their network settings.</KNote>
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
          state={view.writes.setting === "workspace" ? " · Workspace" : " · Anywhere"}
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
                          label: "Workspace (recommended)",
                          text: "The checkout and its Git data, the project's own package caches, the build's temp folder, and what its agent needs to keep its session.",
                        },
                        {
                          value: "anywhere",
                          label: "Anywhere",
                          text: "For a project whose tools must write elsewhere in your home folder or the shared temp folder.",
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
              ? "No folders are listed."
              : `Paths excluded in this profile include ${view.sandbox.setting.readDeny.length === 1 ? view.sandbox.setting.readDeny[0]! : `${view.sandbox.setting.readDeny.length} paths`}.`
          }
        >
          {view.sandbox.setting.machLookup.length > 0 ? (
            <KNote>
              {view.sandbox.setting.machLookup.length} macOS{" "}{view.sandbox.setting.machLookup.length === 1 ? "service" : "services"} allowed
            </KNote>
          ) : null}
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
                <KFormRow label="Excluded paths" hint="One per line: ~/… or a full path." variant="top">
                  <KTextarea
                    id="sandbox-read-deny"
                    name="read-deny"
                    defaultValue={view.sandbox.setting.readDeny.join("\n")}
                    rows={4}
                    placeholder={"~/.ssh\n~/.aws"}
                    aria-label="Excluded paths"
                  />
                </KFormRow>
                <KDisclose summary="Advanced">
                  <KFormRow label="Additional macOS services" variant="top">
                    <KTextarea
                      id="sandbox-mach"
                      name="mach"
                      defaultValue={view.sandbox.setting.machLookup.join("\n")}
                      rows={2}
                      aria-label="Additional macOS services"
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

      {renderCheckAccess()}
    </>
  );
}
