import React from "react";
import type { PeopleView as PeopleDataView } from "../../settings-data.js";
import {
  KActs,
  KButton,
  KChip,
  KDisclose,
  KFacts,
  KLinkButton,
  KNote,
  KSettingsShell,
} from "../ui/kit/index.js";
import {
  KCode,
  KSettingsRecord,
  KSettingsSection,
  SettingsAnswer,
  SettingsSectionForm,
} from "./settings-form.js";
import type {
  PeopleAuditData,
  SettingsBrowserView,
  SettingsFormSpec,
  SessionsViewData,
} from "./settings-types.js";

function roleWords(approver: boolean): string {
  return approver ? "Can manage and approve" : "Can view";
}

function PeopleListView({ view }: { view: PeopleDataView }): React.ReactElement {
  return (
    <KSettingsShell
      group="access"
      title="People"
      lead="Who can see and approve work in this Toolroll."
      back="/settings/access"
    >
      <SettingsAnswer said={view.said} problem={view.problem} />
      <KSettingsSection
        id="people"
        title="People"
        state={` · ${view.people.filter((p) => p.revoked === null).length}`}
      >
        <div className="k-srecs">
          {view.people.map((person, index) => {
            const slug = `person-${index}`;
            const accessForm: SettingsFormSpec = {
              id: `${slug}-access`,
              proof: "people-projects",
              action: "/people/projects",
              gate: true,
              hidden: { name: person.name },
              save: { label: "Save access" },
              confirm: `Change ${person.name}’s projects`,
              note: "Changing access signs this person out and ends their sessions and modes. Work they approved stays recorded.",
              fields: [
                {
                  kind: "select",
                  name: "access",
                  label: "Projects",
                  hint: "With all projects, someone who can manage and approve also manages this Toolroll.",
                  current: person.projects === null ? "all" : "selected",
                  items: [
                    ["selected", "Only the projects ticked below"],
                    ["all", "All projects"],
                  ],
                },
                ...(view.projects.length === 0
                  ? [
                      {
                        kind: "note" as const,
                        text: "Add a project before giving access to some projects only.",
                      },
                    ]
                  : [
                      {
                        kind: "checkboxes" as const,
                        name: "projects",
                        label: "Projects",
                        items: view.projects.map((p) => ({
                          value: p.repo,
                          label: p.name,
                          checked: person.projects !== null && person.projects.includes(p.repo),
                        })),
                      },
                    ]),
              ],
            };
            const closeForm: SettingsFormSpec | null = person.you
              ? null
              : {
                  id: `${slug}-remove`,
                  proof: "people-close",
                  action: "/people/revoke",
                  hidden: { name: person.name },
                  save: { label: `Remove ${person.name}`, variant: "danger" },
                  confirm: `Remove ${person.name}’s sign-in`,
                  note: "Ends their access and everything it signed. History stays.",
                  fields: [],
                };
            const clearThreadSignInForm: SettingsFormSpec | null = !person.threadSignIn
              ? null
              : {
                  id: `${slug}-thread-sign-in`,
                  proof: "flexible-sign-in-clear",
                  action: "/settings/flexible-sign-in-clear",
                  hidden: { person: person.name },
                  save: { label: "Remove their Claude sign-in for threads", variant: "outline" },
                  confirm: `Remove ${person.name}’s Claude sign-in for threads`,
                  note: "Their threads can't reach Claude until they add one again. Toolroll never shows or sets anyone's sign-in.",
                  fields: [],
                };
            const canEdit = view.operator && person.revoked === null;
            return (
              <KSettingsRecord
                key={person.name}
                data-person={person.name}
                title={
                  <>
                    {person.name}
                    {person.you ? <span className="k-muted"> (you)</span> : null}{" "}
                    {person.revoked !== null ? <KChip word="Removed" /> : null}
                  </>
                }
                sub={person.revoked ?? `${roleWords(person.approver)} · ${person.projectNames}`}
                when={person.seen}
                action={<KLinkButton href={person.activity} variant="ghost" sm label="Activity" />}
              >
                {canEdit || view.operator ? (
                  <KDisclose summary={`Edit ${person.name}`}>
                    <KNote>
                      {person.acts.length === 0
                        ? "No recorded acts yet."
                        : `Recent: ${person.acts.slice(0, 3).join(" · ")}`}
                    </KNote>
                    {canEdit ? <SettingsSectionForm form={accessForm} /> : null}
                    {canEdit && closeForm ? <SettingsSectionForm form={closeForm} /> : null}
                    {canEdit && clearThreadSignInForm ? (
                      <SettingsSectionForm form={clearThreadSignInForm} />
                    ) : null}
                  </KDisclose>
                ) : null}
              </KSettingsRecord>
            );
          })}
        </div>
      </KSettingsSection>

      {view.operator ? (
        <KSettingsSection id="invites" title="Invites">
          {view.invites.length === 0 ? (
            <KNote>No open invites.</KNote>
          ) : (
            <div className="k-srecs">
              {view.invites.map((inv) => (
                <KSettingsRecord
                  key={inv.id}
                  title={roleWords(inv.role === "approver")}
                  sub={`${inv.projects} · from ${inv.from}${inv.attempts > 0 ? ` · ${inv.attempts} failed attempt${inv.attempts === 1 ? "" : "s"}` : ""}`}
                  when={`Expires ${inv.expires}`}
                  action={
                    <SettingsSectionForm
                      form={{
                        id: `invite-${inv.id}-cancel`,
                        proof: "people-close",
                        action: "/people/invite-revoke",
                        hidden: { id: String(inv.id) },
                        save: { label: "Cancel invite", variant: "outline", sm: true },
                        confirm: "Cancel this invite",
                        fields: [],
                      }}
                    />
                  }
                />
              ))}
            </div>
          )}
          <KDisclose summary="Invite someone" open={view.invites.length === 0}>
            <SettingsSectionForm
              form={{
                id: "invite-form",
                proof: "people-invite",
                action: "/people/invite",
                native: true,
                save: { label: "Create invite link" },
                confirm: "Invite someone",
                note: "The link works once, for one person, and expires in 72 hours. An invite creates a new way in, so it always asks for your password.",
                fields: [
                  {
                    kind: "radios",
                    name: "role",
                    legend: "They can",
                    current: "viewer",
                    items: [
                      { value: "viewer", label: "Can view", text: "Read work in their projects." },
                      {
                        value: "approver",
                        label: "Can manage and approve",
                        text: "Create, manage and approve work in their projects.",
                      },
                    ],
                  },
                  {
                    kind: "select",
                    name: "access",
                    label: "Projects",
                    hint: "With all projects, someone who can manage and approve also manages this Toolroll.",
                    current: view.openProject === null ? "all" : "selected",
                    items: [
                      ["selected", "Only the projects ticked below"],
                      ["all", "All projects"],
                    ],
                  },
                  ...(view.projects.length === 0
                    ? [
                        {
                          kind: "note" as const,
                          text: "Add a project before giving access to some projects only.",
                        },
                      ]
                    : [
                        {
                          kind: "checkboxes" as const,
                          name: "projects",
                          label: "Projects",
                          items: view.projects.map((p) => ({
                            value: p.repo,
                            label: p.name,
                            checked: view.openProject === p.repo,
                          })),
                        },
                      ]),
                ],
              }}
            />
          </KDisclose>
        </KSettingsSection>
      ) : null}

      {view.filers.length > 0 ? (
        <KSettingsSection
          id="agent-filers"
          title="Agent filers"
          lead="Agents that can propose tasks. You approve what runs."
        >
          <div className="k-srecs">
            {view.filers.map((filer) => (
              <KSettingsRecord
                key={filer.name}
                title={<span className="k-mono">{filer.name}</span>}
                sub={filer.words}
              />
            ))}
          </div>
          <KNote>
            To revoke one, run <KCode>toolroll coordinator revoke &lt;cid&gt; --as you</KCode> on
            this computer.
          </KNote>
        </KSettingsSection>
      ) : null}
    </KSettingsShell>
  );
}

function OwnAccessView({
  ownAccess,
}: {
  ownAccess: { name: string; approver: boolean; projects: readonly string[]; activity: string };
}): React.ReactElement {
  return (
    <KSettingsShell group="access" title="Your access" sub back="/settings/access">
      <KSettingsSection
        id="your-access"
        title={`${ownAccess.name} · ${roleWords(ownAccess.approver)}`}
        lead={
          ownAccess.approver
            ? "You can create, manage and approve work in these projects."
            : "You can read work in these projects."
        }
      >
        <div className="k-srecs">
          {ownAccess.projects.map((proj) => (
            <KSettingsRecord key={proj} title={proj} />
          ))}
        </div>
        <KNote>An instance operator manages invites and project access.</KNote>
        <KActs>
          <KLinkButton href={ownAccess.activity} sm label="Your activity" />
        </KActs>
      </KSettingsSection>
    </KSettingsShell>
  );
}

function PersonAuditView({ audit }: { audit: PeopleAuditData }): React.ReactElement {
  return (
    <KSettingsShell
      group="access"
      title={audit.name}
      lead="API tokens and remote activity"
      sub
      back={audit.backHref}
    >
      <KSettingsSection id="person-tokens" title={`API tokens (${audit.tokens.length})`}>
        {audit.tokens.length === 0 ? (
          <KNote>No API tokens.</KNote>
        ) : (
          <div className="k-srecs">
            {audit.tokens.map((tok) => (
              <KSettingsRecord
                key={tok.id}
                title={
                  <>
                    {tok.name}{" "}
                    {tok.revoked ? <KChip word="Revoked" tone="failed" /> : <KChip word={tok.access} />}
                  </>
                }
                sub={`Expires ${tok.expires}${tok.revoked ? ` · ${tok.revoked}` : ""}`}
                action={
                  <KLinkButton
                    href={`/people?person=${encodeURIComponent(audit.name)}&token-name=${encodeURIComponent(tok.name)}`}
                    variant="ghost"
                    sm
                    label="Filter activity"
                  />
                }
              />
            ))}
          </div>
        )}
      </KSettingsSection>
      <KSettingsSection
        id="person-events"
        title="Remote activity"
        lead={audit.tokenFilter ? `Filtered by token: ${audit.tokenFilter}` : undefined}
      >
        {audit.events.length === 0 ? (
          <KNote>No remote actions recorded.</KNote>
        ) : (
          <div className="k-srecs">
            {audit.events.map((ev, idx) => (
              <KSettingsRecord
                key={idx}
                title={
                  <>
                    {ev.action}{" "}
                    <KChip
                      word={ev.outcome}
                      tone={ev.outcome === "ok" ? "done" : ev.outcome === "refused" || ev.outcome === "error" ? "failed" : ""}
                    />
                  </>
                }
                sub={`${ev.detail}${ev.project ? ` · ${ev.project}` : ""}`}
                when={ev.at}
              />
            ))}
          </div>
        )}
        {audit.nextCursor ? (
          <KActs>
            <KLinkButton
              href={`/people?person=${encodeURIComponent(audit.name)}${audit.tokenFilter ? `&token-name=${encodeURIComponent(audit.tokenFilter)}` : ""}&before=${encodeURIComponent(audit.nextCursor)}`}
              variant="outline"
              sm
              label="Older activity"
            />
          </KActs>
        ) : null}
      </KSettingsSection>
    </KSettingsShell>
  );
}

export function PeopleView({
  view,
}: {
  view: Extract<SettingsBrowserView, { kind: "people" }>;
}): React.ReactElement {
  if (view.mode === "own-access" && view.ownAccess) {
    return <OwnAccessView ownAccess={view.ownAccess} />;
  }
  if (view.mode === "person-audit" && view.audit) {
    return <PersonAuditView audit={view.audit} />;
  }
  if (view.list) {
    return <PeopleListView view={view.list} />;
  }
  return (
    <KSettingsShell group="access" title="People">
      <KNote>No people data.</KNote>
    </KSettingsShell>
  );
}

export function SessionsView({
  data,
  said,
  problem,
}: {
  data: SessionsViewData;
  said: string | null;
  problem: string | null;
}): React.ReactElement {
  const activeTokens = data.tokens.filter((t) => t.revoked === null);
  return (
    <KSettingsShell
      group="access"
      title="Sessions and tokens"
      lead="Signed-in browsers and remote API tokens."
      sub
      back="/settings/access"
    >
      <SettingsAnswer said={said} problem={problem} />
      {data.canSeeEveryone ? (
        <KActs>
          <KLinkButton
            href={data.everyone ? "/settings/sessions" : "/settings/sessions?everyone=1"}
            variant="ghost"
            sm
            label={data.everyone ? "Show only yours" : "Show everyone’s"}
          />
        </KActs>
      ) : null}
      <KSettingsSection id="sessions" title="Signed-in browsers">
        {data.sessions.length === 0 ? (
          <KNote>No active browser sessions.</KNote>
        ) : (
          <div className="k-srecs">
            {data.sessions.map((sess) => (
              <KSettingsRecord
                key={sess.idHash}
                title={
                  <>
                    {data.everyone ? `${sess.account} · ${sess.label}` : sess.label}{" "}
                    {sess.current ? <KChip word="This browser" tone="done" /> : null}
                  </>
                }
                sub={`Signed in ${sess.created}`}
                when={`Last active ${sess.lastUsed}`}
                action={
                  <SettingsSectionForm
                    form={{
                      action: "/settings/sessions",
                      hidden: {
                        action: "end-session",
                        session: sess.idHash,
                        ...(data.everyone ? { everyone: "1" } : {}),
                      },
                      save: {
                        label: sess.current ? "Sign out" : "Sign out browser",
                        variant: "ghost",
                        sm: true,
                      },
                      fields: [],
                    }}
                  />
                }
              />
            ))}
          </div>
        )}
        {data.sessions.length > 1 ? (
          <SettingsSectionForm
            form={{
              action: "/settings/sessions",
              hidden: {
                action: "end-others",
                ...(data.everyone ? { everyone: "1" } : {}),
              },
              save: { label: "Sign out all other browsers", variant: "outline", sm: true },
              fields: [],
            }}
          />
        ) : null}
      </KSettingsSection>

      <KSettingsSection
        id="tokens"
        title="API tokens"
        lead="For scripts, CLI, and remote tools acting as you."
      >
        {data.limitsNote ? <KNote>{data.limitsNote}</KNote> : null}
        {data.tokens.length === 0 ? (
          <KNote>No API tokens.</KNote>
        ) : (
          <div className="k-srecs">
            {data.tokens.map((tok) => (
              <KSettingsRecord
                key={tok.id}
                data-token={tok.id}
                title={
                  <>
                    {data.everyone ? `${tok.account} · ${tok.name}` : tok.name}{" "}
                    {tok.revoked ? (
                      <KChip word="Revoked" tone="failed" />
                    ) : (
                      <KChip word={tok.access} />
                    )}
                  </>
                }
                sub={`Expires ${tok.expires}${tok.revoked ? ` · ${tok.revoked}` : ""}`}
                when={tok.lastUsed ? `Last used ${tok.lastUsed}` : `Created ${tok.created}`}
                action={
                  tok.revoked === null ? (
                    <SettingsSectionForm
                      form={{
                        action: "/settings/sessions",
                        hidden: {
                          action: "revoke-token",
                          token: tok.id,
                          ...(data.everyone ? { everyone: "1" } : {}),
                        },
                        save: { label: "Revoke", variant: "danger", sm: true },
                        fields: [],
                      }}
                    />
                  ) : undefined
                }
              />
            ))}
          </div>
        )}
        <KDisclose summary="Create API token" open={activeTokens.length === 0}>
          {data.hasPassword ? (
            <SettingsSectionForm
              form={{
                id: "create-token-form",
                proof: "sessions-token",
                action: "/settings/sessions",
                hidden: { action: "create-token" },
                native: true,
                save: { label: "Create API token" },
                confirm: "Create API token",
                note: "The secret is shown once after creation.",
                fields: [
                  {
                    kind: "input",
                    id: "token-name",
                    name: "name",
                    label: "Token name",
                    placeholder: "CI or local script",
                    required: true,
                  },
                  ...(data.canAct
                    ? [
                        {
                          kind: "radios" as const,
                          name: "access",
                          legend: "Access",
                          current: "read",
                          items: [
                            { value: "read", label: "Read only", text: "Read status and logs." },
                            { value: "act", label: "Read and act", text: "Approve and send work." },
                          ],
                        },
                      ]
                    : []),
                  {
                    kind: "select",
                    id: "token-days",
                    name: "days",
                    label: "Expires in",
                    current: String(data.daysChoices[0] ?? 30),
                    items: data.daysChoices.map((d) => [String(d), `${d} days`] as const),
                  },
                ],
              }}
            />
          ) : (
            <KNote>Set a password in General before creating API tokens.</KNote>
          )}
        </KDisclose>
      </KSettingsSection>

      {data.requestLimits ? (
        <KSettingsSection
          id="request-limits"
          title="Request limits"
          lead="How many requests each API token may make. A token over its limit is refused until the minute or day resets, and nothing it asked for runs."
        >
          <SettingsSectionForm
            form={{
              id: "limits-everyone",
              proof: "request-limits",
              action: "/settings/request-limits",
              gate: true,
              hidden: { target: "*", action: "save" },
              save: { label: "Save limits" },
              confirm: "Change request limits for everyone's tokens",
              fields: [
                {
                  kind: "input",
                  id: "limits-read",
                  name: "read-per-minute",
                  label: "Read tokens, a minute",
                  hint: `Default ${data.requestLimits.defaults.read.toLocaleString("en-US")}.`,
                  type: "number",
                  value: data.requestLimits.everyone.readPerMinute === null ? "" : String(data.requestLimits.everyone.readPerMinute),
                  placeholder: String(data.requestLimits.defaults.read),
                  min: 1,
                  max: data.requestLimits.maxPerMinute,
                  step: "1",
                },
                {
                  kind: "input",
                  id: "limits-act",
                  name: "act-per-minute",
                  label: "Act tokens, a minute",
                  hint: `Default ${data.requestLimits.defaults.act.toLocaleString("en-US")}.`,
                  type: "number",
                  value: data.requestLimits.everyone.actPerMinute === null ? "" : String(data.requestLimits.everyone.actPerMinute),
                  placeholder: String(data.requestLimits.defaults.act),
                  min: 1,
                  max: data.requestLimits.maxPerMinute,
                  step: "1",
                },
                {
                  kind: "input",
                  id: "limits-day",
                  name: "per-day",
                  label: "Each token, a day",
                  hint: `Default ${data.requestLimits.defaults.day.toLocaleString("en-US")}.`,
                  type: "number",
                  value: data.requestLimits.everyone.perDay === null ? "" : String(data.requestLimits.everyone.perDay),
                  placeholder: String(data.requestLimits.defaults.day),
                  min: 1,
                  max: data.requestLimits.maxPerDay,
                  step: "1",
                },
              ],
            }}
          />
          <SettingsSectionForm
            form={{
              id: "limits-everyone-clear",
              proof: "request-limits",
              action: "/settings/request-limits",
              hidden: { target: "*", action: "clear" },
              save: { label: "Use defaults for everyone", variant: "outline" },
              confirm: "Put everyone's tokens back on the default limits",
              fields: [],
            }}
          />
          {data.requestLimits.liveTokens.length > 0 ? (
            <KDisclose summary="Limits for one token">
              <SettingsSectionForm
                form={{
                  id: "limits-one",
                  proof: "request-limits",
                  action: "/settings/request-limits",
                  save: { label: "Save limits" },
                  confirm: "Change one token's request limits",
                  fields: [
                    {
                      kind: "select",
                      id: "limits-target",
                      name: "target",
                      label: "Token",
                      current: data.requestLimits.liveTokens[0]?.id ?? "",
                      layout: "wide",
                      items: data.requestLimits.liveTokens.map((t) => [t.id, t.label] as const),
                    },
                    {
                      kind: "input",
                      id: "limits-one-minute",
                      name: "per-minute",
                      label: "A minute",
                      hint: "Blank uses everyone's.",
                      type: "number",
                      value: "",
                      placeholder: "Everyone's",
                      min: 1,
                      max: data.requestLimits.maxPerMinute,
                      step: "1",
                    },
                    {
                      kind: "input",
                      id: "limits-one-day",
                      name: "per-day",
                      label: "A day",
                      hint: "Blank uses everyone's.",
                      type: "number",
                      value: "",
                      placeholder: "Everyone's",
                      min: 1,
                      max: data.requestLimits.maxPerDay,
                      step: "1",
                    },
                  ],
                }}
              >
                <input type="hidden" name="action" value="save" />
                <KActs>
                  <KButton sm type="submit" name="action" value="clear" label="Use everyone's limits" />
                </KActs>
              </SettingsSectionForm>
            </KDisclose>
          ) : null}
          <KNote>Only an instance operator sees and changes these.</KNote>
        </KSettingsSection>
      ) : null}
    </KSettingsShell>
  );
}
