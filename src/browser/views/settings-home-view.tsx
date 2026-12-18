import React, { useEffect, useState } from "react";
import { shortcutsHref } from "../bindings.js";
import { searchOf, useBrowserState, usePagePath } from "../render-env.js";
import type { BrowserUpdates } from "../../browser-workspace.js";
import { SETTINGS_GROUP_ICONS, plural, type ChipTone, type KitIcon } from "../../design/kit.js";
import { digestTimes } from "../../digest-times.js";
import { qualityModeTitle } from "../../quality.js";
import { HUB_ANCHORS } from "../../settings-anchors.js";
import { flagsOf, groupTitle, needsByGroup, RESULT_SHOT_CHOICES, settingsNavFor, settingsNeeds } from "../../settings-shared.js";
import type { EmailFacts, ProviderFacts, SettingsFacts, SettingsGroup } from "../../settings-data.js";
import {
  channelOffered,
  NOTIFICATION_CHANNELS,
  NOTIFICATION_STATES,
  setNotificationChannel,
  useNotificationPreferences,
} from "../notifications.js";
import { KActs, KButton, KChip, KCount, KDisclose, KFormRow, KIcon, KLinkButton, KNeedsPanel, KNote, KSettingsShell, SettingsNavContext, RowStatusGlyph, useSettingsGroups } from "../ui/kit/index.js";
import { HiddenPostForm, PostButton, KCode, KSettingsRecord, KSettingsSection, SettingsAnswer, SettingsSectionForm } from "./settings-form.js";
import { StandingDirectionsSection } from "./standing-directions-section.js";

const KeyboardSettings = React.lazy(() => import("./keyboard-settings.js").catch(() => ({
  default: () => <KNote>Couldn’t load shortcuts. <a href={shortcutsHref}>Try again</a></KNote>,
})));

const CHAT_APPS = [["telegram", "Telegram"], ["slack", "Slack"], ["discord", "Discord"], ["teams", "Teams"]] as const;

function andNames(names: readonly string[]): string {
  return names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names.at(-1)}` : (names[0] ?? "");
}

function advancedOn(facts: SettingsFacts): boolean { return facts.advanced === undefined || facts.advanced.on; }

function passwordFree(facts: SettingsFacts): boolean { return facts.local?.owner === true && !facts.local.passwordSet; }

function themeWords(theme: string): string { return theme === "light" ? "Light" : theme === "dark" ? "Dark" : "Auto"; }

function agentsWords(facts: SettingsFacts): string {
  const signed = facts.providers?.find((one) => one.connection !== null && one.tone === "ok") ?? facts.providers?.find((one) => one.tone === "ok");
  return signed ? `${signed.name}: ${signed.words}` : facts.providers === null ? "Choose models for planning and building" : "No agent signed in";
}

function computersWords(facts: SettingsFacts): string {
  if (facts.workers === null) return "Manage where tasks run";
  const taking = facts.workers.filter((one) => one.tone === "ok").length;
  return taking === 0 ? "Nothing is taking work yet" : `${plural(taking, "computer", "computers")} taking work`;
}

function alertsWords(facts: SettingsFacts): string {
  const configured = facts.messaging?.configured ?? [];
  if (configured.length === 0) return "Alerts stay in Toolroll";
  const receiving = facts.messaging?.channel ?? (configured.length === 1 ? configured[0]! : null);
  const name = (id: string) => CHAT_APPS.find(([one]) => one === id)?.[1] ?? id;
  return [receiving ? `${name(receiving)}: alerts go here` : "Several chat apps: choose one", facts.telegram.failing ? "Telegram is failing" : null]
    .filter(Boolean)
    .join(" · ");
}

function approvalWords(facts: SettingsFacts): string {
  return [
    facts.permission ? `New tasks: ${facts.permission.mode === "bypassPermissions" ? "Full access" : "Auto"}` : null,
    facts.quality ? `${qualityModeTitle(facts.quality.mode)} quality` : null,
  ]
    .filter(Boolean)
    .join(" · ") || "Who can approve work";
}

function accessWords(facts: SettingsFacts): string {
  const people =
    facts.people === null
      ? null
      : [
          facts.people.approvers.length ? `${andNames(facts.people.approvers)} can manage and approve` : "",
          facts.people.viewers.length ? `${andNames(facts.people.viewers)} can view` : "",
        ]
          .filter(Boolean)
          .join(" · ");
  return [people || "Who can get in", facts.passwordless === null || passwordFree(facts) ? null : facts.passwordless ? "Passwordless on" : "Passwordless off"]
    .filter(Boolean)
    .join(" · ");
}

function SettingsNavLink({
  href,
  title,
  status,
  icon,
  tone,
  needs = 0,
}: {
  href: string;
  title: string;
  status: React.ReactNode;
  icon?: KitIcon | undefined;
  tone?: ChipTone | undefined;
  needs?: number;
}): React.ReactElement {
  return (
    <a className="k-slink" href={href}>
      {/* The group keeps its icon, as in iOS Settings; only something to act on adds a glyph, by the chevron. */}
      {icon ? <KIcon name={icon} /> : needs || tone !== undefined ? <RowStatusGlyph tone={needs && tone !== "failed" ? "needs" : tone ?? ""} /> : null}
      <span className="k-slink-body">
        <span className="k-slink-t">
          {title}
          {needs > 0 && <KCount n={needs} />}
        </span>
        {needs > 0 && <span className="k-sr">{needs === 1 ? " item needs you" : " items need you"}</span>}
        <span className="k-slink-s">{status}</span>
      </span>
      {icon && (needs > 0 || tone === "needs" || tone === "ask" || tone === "failed") ? <RowStatusGlyph tone={tone === "failed" || tone === "ask" ? tone : "needs"} /> : null}
      <span className="k-chev" aria-hidden="true" />
    </a>
  );
}

function SettingsNavList({ label, children }: { label?: string; children: React.ReactNode }): React.ReactElement {
  return (
    <nav className="k-slinks" aria-label={label ?? "Settings links"}>
      {children}
    </nav>
  );
}

function HubView({ facts, flags }: { facts: SettingsFacts; flags: Record<string, boolean> }): React.ReactElement {
  useEffect(() => {
    const raw = window.location.hash.slice(1);
    if (!raw) return;
    const h = decodeURIComponent(raw);
    if (Object.prototype.hasOwnProperty.call(HUB_ANCHORS, h)) {
      const target = HUB_ANCHORS[h as keyof typeof HUB_ANCHORS];
      if (target) window.location.replace(target);
    }
  }, []);

  const items = settingsNeeds(facts);
  const counts = needsByGroup(items);
  const groups = useSettingsGroups();
  const words: Record<string, string> = {
    general: `Browser settings · advanced features ${advancedOn(facts) ? "on" : "off"}`,
    agents: agentsWords(facts),
    computers: computersWords(facts),
    alerts: alertsWords(facts),
    approval: approvalWords(facts),
    projects: facts.projects.length === 1 ? facts.projects[0]!.name : facts.projects.length ? plural(facts.projects.length, "project", "projects") : "No projects yet",
    access: accessWords(facts),
    spend: "Recorded API cost and monthly limits",
    system: facts.backup?.failed ? facts.backup.words : "Updates, backups and storage",
  };
  const setup: Record<string, ChipTone> = {
    agents: facts.providers?.some(one => one.tone === "ok") ? "done" : "",
    computers: facts.workers?.some(one => one.tone === "ok") ? "done" : flags.computers ? "needs" : "",
    projects: facts.projects.length ? "done" : "",
  };

  return (
    <KSettingsShell group="hub" title="Overview" flags={flags}>
      <SettingsAnswer said={facts.said} problem={facts.problem} />
      <KNeedsPanel
        items={items.map(item => ({
          title: item.title,
          text: item.text,
          action: <KLinkButton href={item.action[1]} label={item.action[0]} />,
        }))}
      />
      {facts.local?.owner === true && !facts.local.passwordSet ? (
        <KSettingsSection
          id="set-password"
          title="Let agents work on their own"
          lead="Agents can work on their own, merge and release only after you set a password."
        >
          <KActs>
            <KLinkButton href="/password/set?next=%2Fsettings" sm label="Set a password" />
          </KActs>
        </KSettingsSection>
      ) : null}
      <SettingsNavList label="Settings groups">
        <SettingsNavLink href={shortcutsHref} icon="keyboard" title="Keyboard shortcuts" status="Find or change a shortcut" />
        <SettingsNavLink href="/settings/general?section=appearance" icon="monitor" title="Appearance" status={themeWords(facts.theme)} />
        {groups.map(([label, slug, href]) => (
          <SettingsNavLink
            key={slug}
            href={href}
            title={label}
            status={words[slug] ?? ""}
            icon={SETTINGS_GROUP_ICONS[slug]}
            tone={setup[slug]}
            needs={counts[slug] ?? 0}
          />
        ))}
      </SettingsNavList>
    </KSettingsShell>
  );
}

function ProviderRecord({ one }: { one: ProviderFacts }): React.ReactElement {
  const chipTone = one.tone === "ok" ? "done" : one.tone === "warn" ? "failed" : "";
  return (
    <KSettingsRecord
      data-provider={one.provider}
      title={
        <>
          {one.name} <KChip word={one.words} tone={chipTone} />
        </>
      }
      sub={one.connection === null ? one.usage : `${one.connection.words}${one.connection.facts ? ` · ${one.connection.facts}` : ""}`}
      when={one.hint?.line}
    >
      <KDisclose summary={`Manage ${one.name}`}>
        {one.hint ? (
          <>
            <KNote>{one.hint.fix}</KNote>
            <KCode>{one.hint.command}</KCode>
          </>
        ) : null}
        <SettingsSectionForm
          form={{
            id: `provider-${one.provider}`,
            proof: "provider-key",
            action: "/settings/provider-key",
            gate: true,
            hidden: { provider: one.provider },
            save: { label: `Save ${one.name}` },
            fields: [
              ...(one.subscriptionCapable
                ? [
                    {
                      kind: "select" as const,
                      name: "auth-mode",
                      label: "How it’s paid",
                      hint: `${one.usage} · ${one.envName}`,
                      current: one.mode,
                      items: [
                        ["subscription", `${one.name} subscription`],
                        ["api-key", "API key"],
                      ] as const,
                    },
                  ]
                : [{ kind: "note" as const, text: `${one.usage} · ${one.envName}` }]),
              {
                kind: "secret",
                id: `key-${one.provider}`,
                name: "value",
                label: `${one.name} API key`,
                hint: "Stored privately on this computer and never shown again.",
                placeholder: one.set ? "Paste to replace the stored key" : "Paste a key",
              },
            ],
            extraButtons:
              one.connection !== null
                ? [{ label: "Check again", formaction: "/settings/connection/check", variant: "ghost", sm: true }]
                : undefined,
          }}
        />
        {one.set ? (
          <SettingsSectionForm
            form={{
              id: `provider-${one.provider}-clear`,
              proof: "provider-key-clear",
              action: "/settings/provider-key-clear",
              hidden: { provider: one.provider },
              save: { label: "Remove key", variant: "danger" },
              note: "Runs that use this API key stop until you add one again.",
              fields: [],
            }}
          />
        ) : null}
      </KDisclose>
    </KSettingsRecord>
  );
}

function AgentsGroupView({ facts, flags }: { facts: SettingsFacts; flags: Record<string, boolean> }): React.ReactElement {
  return (
    <KSettingsShell
      group="agents"
      title="Agents and models"
      lead="Which agent does the work, how it’s paid for, and which model plans, builds and reviews."
      flags={flags}
    >
      <SettingsAnswer said={facts.said} problem={facts.problem} />
      {facts.providers !== null ? (
        <KSettingsSection
          id="providers"
          title="How agents are paid for"
          lead="A plan first; an API key is used when the agent is set to it, or for agents without a plan. Keys stay on this computer."
        >
          <div className="k-srecs">
            {facts.providers.map((one) => (
              <ProviderRecord key={one.provider} one={one} />
            ))}
          </div>
          <KNote>
            <a className="k-link" href="/control">
              Set up a project’s builder
            </a>
          </KNote>
        </KSettingsSection>
      ) : null}
      {facts.workers !== null ? (
        <div id="workers">
          <SettingsNavList label="Computers">
            <SettingsNavLink href="/settings/computers?section=builders" icon="server" title="Computers that build" status="In Settings → Computers" />
          </SettingsNavList>
        </div>
      ) : null}
      <SettingsNavList label="In this group">
        <SettingsNavLink href="/settings/models" icon="cpu" title="Models" status="Which model plans, builds and reviews" />
        <SettingsNavLink href="/settings/lead" icon="send" title="Chat" status="Choose your chat assistant" />
        {advancedOn(facts) ? <SettingsNavLink href="/settings/lead/subagents" icon="agents" title="Subagents" status="Manage your assistant’s helpers" /> : null}
        <SettingsNavLink href="/settings/tools" icon="settings" title="Tools" status="What builds can use, per project" />
        <SettingsNavLink href="/settings/skills" icon="bolt" title="Plug-ins" status="Reusable instructions for agents" />
        <SettingsNavLink href="/settings/knowledge" icon="file" title="Knowledge" status="What agents know about each project" />
        {advancedOn(facts) ? <SettingsNavLink href="/settings/learning" icon="list" title="Learning" status="Lessons kept from finished work" /> : null}
      </SettingsNavList>
      <StandingDirectionsSection projects={facts.projects.map((p) => p.name)} />
    </KSettingsShell>
  );
}

function usePushSubscription(available: boolean): string {
  const [pushMessage, setPushMessage] = useState("");
  useEffect(() => {
    if (!available) return;
    if (!("serviceWorker" in navigator) || !("PushManager" in window)) return;
    const link = document.createElement("link");
    link.rel = "manifest";
    link.href = "/manifest.webmanifest";
    document.head.appendChild(link);
    navigator.serviceWorker.register("/sw.js", { scope: "/" }).catch(() => {});

    const fill = async (form: HTMLFormElement): Promise<string | null> => {
      try {
        const granted = await Notification.requestPermission();
        if (granted !== "granted") { const msg = "Notifications are blocked for this site in the browser settings."; setPushMessage(msg); return msg; }
        const keyResp = await fetch("/push/key");
        const keyJson = (await keyResp.json()) as { key: string };
        const reg = await navigator.serviceWorker.ready;
        const appKey = Uint8Array.from(atob(keyJson.key.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
        const sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: appKey });
        const raw = sub.toJSON();
        const endpointInput = form.querySelector("[name=endpoint]") as HTMLInputElement | null;
        const p256Input = form.querySelector("[name=p256dh]") as HTMLInputElement | null;
        const authInput = form.querySelector("[name=auth]") as HTMLInputElement | null;
        if (endpointInput) endpointInput.value = sub.endpoint;
        if (p256Input) {
          p256Input.value = (raw.keys?.p256dh ?? "").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
        }
        if (authInput) {
          authInput.value = (raw.keys?.auth ?? "").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
        }
        return null;
      } catch {
        const msg = "Couldn’t subscribe: the browser said no.";
        setPushMessage(msg);
        return msg;
      }
    };

    const form = document.getElementById("push-form") as HTMLFormElement | null;
    if (!form) return;
    form.setAttribute("data-k-prepare", "");
    const onPrepare = (e: Event) => {
      const custom = e as CustomEvent<{ done: (problem: string | null) => void }>;
      void fill(form).then((problem) => custom.detail.done(problem));
    };
    form.addEventListener("k-prepare", onPrepare);
    return () => { form.removeEventListener("k-prepare", onPrepare); link.remove(); };
  }, [available]);
  return pushMessage;
}

function EmailSection({ email }: { email: EmailFacts }): React.ReactElement {
  const google = email.google.connected;
  const status =
    google !== null
      ? `${google}, through Google`
      : email.set
        ? `From ${email.from} through ${email.host}${email.imapHost === "" ? "" : ` · reads ${email.imapHost}`}`
        : "Not set up";
  return (
    <KSettingsSection id="email" title="Email" state={` · ${status}`} lead="Send email steps send from this account, and Email inbox triggers read it.">
      {google !== null ? (
        <HiddenPostForm action="/settings/google/disconnect">
          <KNote>
            Signed in with Google as <b>{google}</b>. Mail is sent and read through it.
          </KNote>
          <KActs>
            <KButton sm type="submit" formAction="/settings/email-test" label="Send a test email" />
            <KButton sm type="submit" formAction="/settings/email-read-test" label="Check the inbox" />
            <KButton sm variant="ghost" type="submit" label="Disconnect Google" />
          </KActs>
        </HiddenPostForm>
      ) : (
        <>
          <KDisclose summary={email.set ? "Change the mail server" : "Set up a mail server"} open={!email.set && email.google.clientId === ""}>
            <SettingsSectionForm
              form={{
                id: "email-form",
                proof: "email",
                action: "/settings/email",
                gate: true,
                save: { label: "Save email" },
                fields: [
                  { kind: "note", text: "For Gmail: smtp.gmail.com, port 587, your address, and an app password. To read mail too, add imap.gmail.com." },
                  { kind: "input", id: "email-host", name: "host", label: "Mail server", value: email.host, placeholder: "smtp.gmail.com", required: true },
                  {
                    kind: "input",
                    id: "email-port",
                    name: "port",
                    type: "number",
                    label: "Port",
                    value: String(email.port),
                    min: 1,
                    max: 65535,
                    required: true,
                  },
                  {
                    kind: "input",
                    id: "email-from",
                    name: "from",
                    type: "email",
                    label: "Send from",
                    value: email.from,
                    placeholder: "you@example.com",
                    required: true,
                  },
                  { kind: "input", id: "email-user", name: "user", label: "Username", hint: "Usually the same address.", value: email.user },
                  {
                    kind: "secret",
                    id: "email-password",
                    name: "password",
                    label: "Mail server password",
                    hint: email.set ? "Leave empty to keep the saved one." : "An app password.",
                  },
                  {
                    kind: "switch",
                    id: "email-secure",
                    name: "secure",
                    label: "Use SSL from the start",
                    hint: "Port 465.",
                    switchLabel: "SSL",
                    on: email.secure,
                  },
                  {
                    kind: "input",
                    id: "email-imap",
                    name: "imapHost",
                    label: "Read mail from",
                    hint: "Optional.",
                    value: email.imapHost,
                    placeholder: "imap.gmail.com",
                  },
                  {
                    kind: "input",
                    id: "email-imap-port",
                    name: "imapPort",
                    type: "number",
                    label: "Reading port",
                    value: String(email.imapPort),
                    min: 1,
                    max: 65535,
                  },
                ],
              }}
            />
            {email.set ? (
              <HiddenPostForm action="/settings/email-test">
                <KActs>
                  <KButton sm type="submit" label="Send a test email" />
                  {email.imapHost !== "" ? <KButton sm type="submit" formAction="/settings/email-read-test" label="Check the inbox" /> : null}
                </KActs>
              </HiddenPostForm>
            ) : null}
          </KDisclose>
          <KDisclose summary="Or sign in with a Google account" open={email.google.clientId !== "" && !email.set}>
            <ol className="k-note">
              <li>
                In Google Cloud Console, make an OAuth client of type Web application, and set the consent screen to In production (while it’s in Testing,
                Google ends the connection after 7 days).
              </li>
              {email.google.redirect === null ? (
                <li>Open these settings on this computer (localhost) or at your https address to see the redirect address to add.</li>
              ) : (
                <li>
                  Add this as an authorized redirect address:{" "}<KCode data-google-redirect="">{email.google.redirect}</KCode>
                </li>
              )}
              <li>Paste the client ID and secret here, then connect. Google warns that it hasn’t verified the app: it’s your own, so continue.</li>
            </ol>
            <SettingsSectionForm
              form={{
                id: "google-form",
                proof: "google",
                action: "/settings/google",
                native: true,
                save: { label: "Connect Google" },
                fields: [
                  {
                    kind: "input",
                    id: "google-id",
                    name: "clientId",
                    label: "Client ID",
                    value: email.google.clientId,
                    placeholder: "….apps.googleusercontent.com",
                    required: true,
                  },
                  {
                    kind: "secret",
                    id: "google-secret",
                    name: "clientSecret",
                    label: "Client secret",
                    hint: email.google.clientId !== "" ? "Leave empty to keep the saved one." : null,
                  },
                ],
              }}
            />
          </KDisclose>
        </>
      )}
    </KSettingsSection>
  );
}

function NotificationsByStateSection(): React.ReactElement {
  const prefs = useNotificationPreferences();
  const toggle = (state: (typeof NOTIFICATION_STATES)[number]["key"], channel: (typeof NOTIFICATION_CHANNELS)[number]["key"], checked: boolean) => {
    setNotificationChannel(state, channel, checked);
    if (channel === "systemNotification" && checked && typeof Notification !== "undefined" && Notification.permission === "default") {
      void Notification.requestPermission().catch(() => {});
    }
  };
  return (
    <KSettingsSection id="state-notifications" title="Notifications">
      <div className="k-notif-grid" role="table" aria-label="Notifications by state">
        <div className="k-notif-head" role="row">
          <span role="columnheader">State</span>
          {NOTIFICATION_CHANNELS.map(ch => (
            <span key={ch.key} role="columnheader" className="k-notif-col">{ch.label}</span>
          ))}
        </div>
        {NOTIFICATION_STATES.map(st => (
          <div key={st.key} className="k-notif-row" role="row" data-notification-state={st.key}>
            <span className="k-notif-state" role="rowheader">
              <RowStatusGlyph tone="" state={st.key} />
              <span>{st.label}</span>
            </span>
            {NOTIFICATION_CHANNELS.map(ch => {
              if (!channelOffered(st.key, ch.key)) {
                return <span key={ch.key} className="k-notif-cell" role="cell" aria-label={`${st.label}: no ${ch.label.toLowerCase()} on the web`}>
                  <span className="k-notif-mobile-label">{ch.label}</span><span aria-hidden="true">—</span>
                </span>;
              }
              const checked = prefs[st.key][ch.key];
              const id = `notif-${st.key}-${ch.key}`;
              return (
                <label key={ch.key} htmlFor={id} className="k-notif-cell" role="cell">
                  <span className="k-notif-mobile-label">{ch.label}</span>
                  <input
                    id={id}
                    type="checkbox"
                    className="k-notif-check"
                    checked={checked}
                    aria-label={`${st.label}: ${ch.label}`}
                    onChange={event => toggle(st.key, ch.key, event.target.checked)}
                  />
                </label>
              );
            })}
          </div>
        ))}
      </div>
    </KSettingsSection>
  );
}

function AlertsGroupView({ facts, flags }: { facts: SettingsFacts; flags: Record<string, boolean> }): React.ReactElement {
  const pushMessage = usePushSubscription(facts.push?.available === true);
  const configured = facts.messaging?.configured ?? [];
  const receiving = facts.messaging?.channel ?? (configured.length === 1 ? configured[0]! : null);
  const appName = (id: string) => CHAT_APPS.find(([one]) => one === id)?.[1] ?? id;

  return (
    <KSettingsShell group="alerts" title="Chat apps and alerts" lead="What reaches you, where, and how." flags={flags}>
      <SettingsAnswer said={facts.said} problem={facts.problem} />
      <NotificationsByStateSection />
      {facts.messaging?.legacyWarning ? (
        <KNote>
          Legacy webhooks are deprecated. Connect{" "}
          <a className="k-link" href="/settings/slack">
            Slack
          </a>{" "}
          or{" "}
          <a className="k-link" href="/settings/discord">
            Discord
          </a>{" "}
          instead.
        </KNote>
      ) : null}

      <KSettingsSection id="chat-apps" title="Chat apps" lead="Get alerts on your phone and answer from it. Each app has its own steps.">
        <SettingsNavList label="Chat apps">
          {CHAT_APPS.map(([id, name]) => (
            <SettingsNavLink
              key={id}
              href={`/settings/${id}`}
              title={name}
              tone={id === "telegram" && facts.telegram.failing ? "failed" : configured.includes(id) ? "done" : ""}
              needs={id === "telegram" && facts.telegram.failing ? 1 : 0}
              status={
                facts.messaging === null
                  ? "Set up"
                  : !configured.includes(id)
                    ? "Not set up"
                    : id === "telegram" && facts.telegram.failing
                      ? "Has a problem"
                      : receiving === id && !facts.messaging.implicit
                        ? "Alerts go here"
                        : "Connected"
              }
            />
          ))}
        </SettingsNavList>
      </KSettingsSection>

      {facts.chat !== null ? (
        <KSettingsSection id="notifications" title="What reaches you">
          <SettingsSectionForm
            form={{
              id: "reach-form",
              proof: "notifications",
              action: "/settings/notifications",
              gate: true,
              fields: [
                {
                  kind: "radios",
                  name: "mode",
                  legend: "Chat messages",
                  current: facts.chat.mode,
                  items: [
                    { value: "quiet", label: "Only when I’m needed", text: "One message per task, updated as it moves." },
                    { value: "all", label: "Every step", text: "A new message for each update." },
                  ],
                },
                {
                  kind: "select",
                  name: "digest",
                  label: "Evening digest",
                  hint: "One message: what finished, what waits, what failed.",
                  current: facts.chat.digestAt ?? "off",
                  items: digestTimes(facts.chat.digestAt),
                },
                {
                  kind: "select",
                  name: "screenshots",
                  label: "Screenshots with results",
                  current: facts.chat.screenshots ?? "off",
                  items: RESULT_SHOT_CHOICES,
                },
              ],
            }}
          />
          {facts.chat.projects && facts.chat.projects.length > 0 ? (
            <>
              {facts.chat.projects.map((one) => {
                const slug = one.repo.replace(/[^a-z0-9]+/gi, "-");
                return (
                  <SettingsSectionForm
                    key={one.repo}
                    form={{
                      id: `mute-${slug}`,
                      proof: "notifications-mute",
                      action: "/settings/notifications/mute",
                      gate: true,
                      hidden: { repo: one.repo },
                      fields: [
                        {
                          kind: "switch",
                          id: `pings-${slug}`,
                          name: "pings",
                          label: one.name,
                          hint: one.muted ? "Muted: no pings" : "Pings on",
                          switchLabel: "Pings",
                          on: !one.muted,
                        },
                      ],
                    }}
                  />
                );
              })}
              <KNote>Muted projects still show in Work and the evening digest.</KNote>
            </>
          ) : null}
        </KSettingsSection>
      ) : null}

      {facts.messaging !== null && (facts.messaging.configured.length >= 2 || facts.messaging.implicit) ? (
        <KSettingsSection
          id="alert-service"
          title="Where alerts go"
          lead="Alerts go through one app, so you are never notified twice. Telegram still takes taps and replies when another app sends alerts."
        >
          {facts.messaging.implicit ? <KNote>Several are connected and none was chosen. Pick one.</KNote> : null}
          <SettingsSectionForm
            form={{
              id: "messaging-form",
              proof: "messaging",
              action: "/settings/messaging",
              gate: true,
              fields: [
                {
                  kind: "radios",
                  name: "primary",
                  legend: "Where alerts go",
                  current: facts.messaging.channel ?? "",
                  items: facts.messaging.configured.map((one) => ({
                    value: one,
                    label: appName(one),
                    text: one === "telegram" ? "Answer buttons and replies" : "Messages with links; acting stays here",
                  })),
                },
              ],
            }}
          />
        </KSettingsSection>
      ) : null}

      {facts.digest !== null ? (
        <KSettingsSection id="telegram-digest" title="Telegram digest" lead="Bundle routine updates. Anything that needs you still arrives at once.">
          <SettingsSectionForm
            form={{
              id: "digest-form",
              proof: "telegram-digest",
              action: "/settings/telegram-digest",
              gate: true,
              said: facts.digest.held,
              fields: [
                {
                  kind: "select",
                  name: "every",
                  label: "Send a digest",
                  current: facts.digest.every,
                  items: [
                    ["off", "Off: send each update"],
                    ["30", "Every 30 minutes"],
                    ["60", "Every hour"],
                    ["240", "Every 4 hours"],
                    ["720", "Every 12 hours"],
                    ["1440", "Once a day"],
                  ],
                },
              ],
            }}
          />
        </KSettingsSection>
      ) : null}

      {facts.push !== null ? (
        <KSettingsSection
          id="this-device"
          title="This device"
          lead="A notification when something needs you. On iPhone, add this app to your Home Screen first."
        >
          {facts.push.devices.length > 0 ? (
            <div className="k-srecs">
              {facts.push.devices.map((dev) => (
                <KSettingsRecord
                  key={dev.id}
                  title={dev.words}
                  sub={dev.state === "ok" ? undefined : dev.state === "failing" ? "Failing" : "Expired"}
                  action={
                    dev.removable ? (
                      <PostButton action="/push/remove" fields={{ id: String(dev.id) }} variant="ghost" label={`Remove ${dev.words.split(" · ")[0] ?? "device"}`} />
                    ) : undefined
                  }
                />
              ))}
            </div>
          ) : null}
          {facts.push.available ? (
            <SettingsSectionForm
              form={{
                id: "push-form",
                proof: "push-subscribe",
                action: "/push/subscribe",
                hidden: { endpoint: "", p256dh: "", auth: "" },
                save: { label: "Get alerts on this device", variant: "tinted" },
                native: true,
                confirm: "Get alerts on this device",
                fields: [],
              }}
            >
              <p className="k-note" id="push-state" aria-live="polite">
                {pushMessage}
              </p>
            </SettingsSectionForm>
          ) : (
            <KNote>Alerts need a secure (https) address for this app.</KNote>
          )}
        </KSettingsSection>
      ) : null}

      {facts.phone !== null ? (
        <KSettingsSection id="phone" title="Toolroll in your phone's browser">
          <p className="k-note">
            Open Toolroll itself in your phone's browser, over your own private network. Or use the{" "}
            <a className="k-link" href="/settings/phone">
              Toolroll iPhone app
            </a>
            .
          </p>
          <p className="k-note" data-phone-tailnet="">
            {facts.phone.tailnet === null ? (
              <>
                Install{" "}
                <a className="k-link" href="https://tailscale.com/download">
                  Tailscale
                </a>{" "}
                on this computer and your phone, then reload this page for the address.
              </>
            ) : facts.phone.tailnet.restart === null ? (
              <>
                On your phone, open <KCode>{facts.phone.tailnet.address}</KCode> and sign in.
              </>
            ) : (
              <>
                Start Toolroll with <KCode>{facts.phone.tailnet.restart}</KCode>, then on your phone open <KCode>{facts.phone.tailnet.address}</KCode> and sign
                in.
              </>
            )}
          </p>
        </KSettingsSection>
      ) : null}

      {facts.email !== null ? <EmailSection email={facts.email} /> : null}

      {facts.approver && facts.browser && facts.installation ? (
        <KSettingsSection id="telegram-token" title="Telegram bot token" state={` · ${facts.telegram.state}`}>
          <KNote>Current: {facts.telegram.current}</KNote>
          {facts.telegram.delivery !== null ? (
            <p className="k-note" data-telegram-delivery="">
              {facts.telegram.delivery}
            </p>
          ) : null}
          <SettingsSectionForm
            form={{
              id: "telegram-token-form",
              proof: "telegram-token",
              action: "/settings/telegram-token",
              gate: true,
              save: { label: "Save token" },
              fields: [
                {
                  kind: "secret",
                  id: "telegram-token-field",
                  name: "token",
                  label: "Token from @BotFather",
                  hint: "Stored privately on this computer. Then pair your phone on the Telegram page.",
                },
              ],
            }}
          />
          <KNote>
            In Telegram, send <KCode>/status</KCode>, <KCode>/task &lt;id&gt;</KCode> or{" "}<KCode>/help</KCode>; these use no AI model.
          </KNote>
        </KSettingsSection>
      ) : null}
    </KSettingsShell>
  );
}

function ProjectsGroupView({ facts, flags }: { facts: SettingsFacts; flags: Record<string, boolean> }): React.ReactElement {
  return (
    <KSettingsShell group="projects" title="Projects" lead="Each project has its own network, writes, checks, pull requests and tools." flags={flags}>
      <SettingsAnswer said={facts.said} problem={facts.problem} />
      {facts.projectsFolder && facts.projectsFolder.folders.length > 0 ? (
        <KSettingsSection
          id="projects-folder"
          title={facts.projectsFolder.folders.length === 1 ? "Projects folder" : "Projects folders"}
          lead="Toolroll can add any git repository inside it."
        >
          {facts.projectsFolder.folders.map((one) => (
            <KFormRow key={one.path} label="Folder" variant="inline">
              <span className="k-mono">{one.shown}</span>
            </KFormRow>
          ))}
        </KSettingsSection>
      ) : null}
      {facts.projects.length === 0 ? (
        <KSettingsSection id="projects" title="Projects">
          <KNote>
            No projects yet.{" "}
            <a className="k-link" href="/projects">
              Add one on Projects
            </a>
            .
          </KNote>
        </KSettingsSection>
      ) : (
        <>
          <SettingsNavList label="Projects">
            {facts.projects.map((one) => (
              <SettingsNavLink
                key={one.repo}
                href={`/settings/project?repo=${encodeURIComponent(one.repo)}`}
                title={one.name}
                icon="folder"
                status={<span className="k-mono">{one.repo}</span>}
              />
            ))}
          </SettingsNavList>
          <SettingsNavList label="For each project">
            <SettingsNavLink href="/settings/checks" icon="tasks" title="Checks" status="What runs after each build" />
            <SettingsNavLink href="/settings/pull-requests" icon="code" title="Pull requests" status="How finished work reaches GitHub" />
            <SettingsNavLink href="/settings/tools" icon="settings" title="Tools" status="What builds can use" />
            <SettingsNavLink href="/control" icon="server" title="Builder setup" status="Agent, model and preparation command" />
          </SettingsNavList>
        </>
      )}
    </KSettingsShell>
  );
}

function AccessGroupView({ facts, flags }: { facts: SettingsFacts; flags: Record<string, boolean> }): React.ReactElement {
  const people = facts.people;
  return (
    <KSettingsShell group="access" title="People and sign-in" lead="Who can get in, how they sign in, and the ways in they hold." flags={flags}>
      <SettingsAnswer said={facts.said} problem={facts.problem} />
      <SettingsNavList label="People and sign-in">
        <SettingsNavLink
          href="/people" icon="people"
          title="People"
          status={
            people === null
              ? "Your own access"
              : [
                  accessWords({ ...facts, passwordless: null }),
                  people.invites === 0 ? "no open invites" : plural(people.invites, "open invite", "open invites"),
                ].join(" · ")
          }
        />
        <SettingsNavLink
          href="/settings/sessions" icon="list"
          title="Sessions and tokens"
          status={`${plural(facts.access.sessions, "session", "sessions")} signed in · ${plural(facts.access.tokens, "API token", "API tokens")}`}
        />
        <SettingsNavLink href="/settings/passkeys" icon="shield" title="Passkeys" status="Your passkeys for signing in" />
        {facts.approver ? <SettingsNavLink href="/settings/phone" icon="monitor" title="Phone" status="Pair, rename or remove an iPhone" /> : null}
        {facts.operator && (advancedOn(facts) || facts.sso !== null) ? (
          <SettingsNavLink
            href="/settings/sign-in" icon="people"
            title="Sign-in with a provider"
            status={facts.sso === null ? "Not set up: everyone uses a password" : `People sign in with ${facts.sso}`}
          />
        ) : null}
        {facts.operator && (advancedOn(facts) || facts.passwordless === true) ? (
          <SettingsNavLink
            href="/settings/passwordless" icon="shield"
            title="Passwordless"
            status={facts.passwordless ? "On: most approvals need no password" : "Off: approvals ask for your password"}
          />
        ) : null}
        {facts.local?.canTurnOff === true ? (
          <div id="local-mode">
            <SettingsNavLink href="/settings/general?section=local-mode" icon="home" title="Local mode" status="On · in General" />
          </div>
        ) : null}
      </SettingsNavList>
    </KSettingsShell>
  );
}

function UpdatesSummarySection({ updates }: { updates: BrowserUpdates }): React.ReactElement {
  const latest = updates.latest;
  const newer = latest !== null && latest.newer ? latest : null;
  const state = newer ? `${newer.version} is available` : !updates.check.on ? "Checks are off" : latest === null ? "Not checked yet" : "Up to date";
  return (
    <KSettingsSection id="updates" title="Updates" state={` · ${state}`}>
      <KFormRow label="This version" hint={newer?.security ? "The newer version has security fixes." : undefined} variant="inline">
        <span className="k-mono">{updates.current}</span>
      </KFormRow>
      {newer !== null ? (
        <>
          <KNote>Run this on this computer, then restart Toolroll:</KNote>
          <KCode>{updates.updateCommand}</KCode>
          <KActs>
            <KLinkButton sm variant="ghost" href={newer.url} label="Release notes" />
          </KActs>
          {newer.notes !== "" ? (
            <KDisclose summary={`What’s new in ${newer.version}`}>
              <pre className="k-scode">{newer.notes}</pre>
            </KDisclose>
          ) : null}
        </>
      ) : null}
      {updates.check.canManage && !updates.check.byEnv ? (
        <HiddenPostForm action="/settings/updates/checks" hiddenFields={{ check: updates.check.on ? "off" : "on" }}>
          <KFormRow label="Check once a day" hint="One anonymous request to npm and GitHub. Nothing about you is sent." variant="inline">
            <KButton sm type="submit" label={updates.check.on ? "Turn off" : "Turn on"} />
          </KFormRow>
        </HiddenPostForm>
      ) : updates.check.byEnv ? (
        <KNote>Daily checks are off by TOOLROLL_NO_UPDATE_CHECK.</KNote>
      ) : null}
      {updates.workers.map((one) => (
        <KFormRow key={one.name} label={one.name} hint={one.older ? "Older than this computer" : undefined} variant="inline">
          <span className="k-mono">{one.version ?? "Version not reported"}</span>
        </KFormRow>
      ))}
    </KSettingsSection>
  );
}

function SystemGroupView({ facts, flags }: { facts: SettingsFacts; flags: Record<string, boolean> }): React.ReactElement {
  return (
    <KSettingsShell group="system" title={groupTitle("system")} flags={flags}>
      <SettingsAnswer said={facts.said} problem={facts.problem} />
      {facts.updates !== null ? <UpdatesSummarySection updates={facts.updates} /> : null}
      {facts.runtimeDrift && <KNote>{facts.runtimeDrift}</KNote>}
      {facts.firstResult && <KNote>{facts.firstResult}</KNote>}
      <SettingsNavList label="In this group">
        {facts.operator && (
          <>
            <SettingsNavLink
              href="/settings/updates" icon="arrow"
              title="Updates"
              status={!facts.updates && facts.version ? `Toolroll ${facts.version}` : "Manage updates"}
            />
            <SettingsNavLink
              href="/settings/backups" icon="server"
              title="Backups"
              status={facts.backup?.words ?? "When and where the database is copied"}
              tone={facts.backup?.failed ? "failed" : undefined}
              needs={facts.backup?.failed ? 1 : 0}
            />
            <SettingsNavLink href="/settings/storage" icon="folder" title="Storage" status="Manage task folders on this computer" />
            <SettingsNavLink href="/settings/retention" icon="list" title="Retention" status="How long run logs and chats are kept" />
            {advancedOn(facts) ? (
              <SettingsNavLink href="/settings/monitoring" icon="monitor" title="Monitoring" status="Send the audit stream and traces to your own systems" />
            ) : null}
            <SettingsNavLink href="/settings/data" icon="file" title="Data export" status="Everything except secrets, as one download" />
          </>
        )}
        <SettingsNavLink href="/settings/integrations" icon="flows" title="Integrations" status="Check connected services" />
      </SettingsNavList>
    </KSettingsShell>
  );
}

export function SettingsHomeView({ group, facts }: { group: SettingsGroup; facts: SettingsFacts }): React.ReactElement {
  const nav = settingsNavFor(facts.operator, facts.approver, advancedOn(facts));
  const [interactive] = useBrowserState(() => false, () => true);
  const shortcuts = searchOf(usePagePath()).get("section") === "shortcuts" && group === "hub";
  const loading = <KNote>Loading shortcuts…</KNote>;
  return <SettingsNavContext.Provider value={nav}>{shortcuts
    ? <KSettingsShell group="general" title="Keyboard shortcuts" back="/settings">
      {interactive ? <React.Suspense fallback={loading}><KeyboardSettings key={facts.name} user={facts.name} /></React.Suspense> : loading}
    </KSettingsShell> : groupPage(group, facts)}</SettingsNavContext.Provider>;
}

function groupPage(group: SettingsGroup, facts: SettingsFacts) {
  const flags = flagsOf(needsByGroup(settingsNeeds(facts)));
  switch (group) {
    case "hub":
      return <HubView facts={facts} flags={flags} />;
    case "agents":
      return <AgentsGroupView facts={facts} flags={flags} />;
    case "alerts":
      return <AlertsGroupView facts={facts} flags={flags} />;
    case "projects":
      return <ProjectsGroupView facts={facts} flags={flags} />;
    case "access":
      return <AccessGroupView facts={facts} flags={flags} />;
    case "system":
      return <SystemGroupView facts={facts} flags={flags} />;
    case "approval":
      return <HubView facts={facts} flags={flags} />;
  }
}
