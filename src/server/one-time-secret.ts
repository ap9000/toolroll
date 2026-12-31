import type { ReactElement, ReactNode } from "react";
import type {
  SettingsBrowserView,
  SettingsFieldSpec,
  SettingsFormSpec,
} from "../browser/views/settings-types.js";
import { html, reactMarkup, type Html } from "../html.js";
import { groupTitle, type SettingsGroup } from "../settings-data.js";
import { PROOF_INVENTORY, type ProofRow } from "../settings-proofs.js";
import { screen, type Chrome, type Screen } from "./screen.js";
import { requestContext } from "./request-context.js";
// React comes from the server render's bundle: the installed package has no React of its own.
import { Fragment, h, renderToStaticMarkup } from "../workspace-ssr.js";

function proofRowOf(proof: string): ProofRow | undefined {
  return PROOF_INVENTORY.find((row) => row.id === proof);
}

function isTypedOnlyProof(row: ProofRow): boolean {
  return row.proof === "typed-password" || row.proof === "typed-now-operator";
}

function shellBackLabel(group: SettingsGroup | "general" | "computers"): string {
  if (group === "general") return "General";
  if (group === "computers") return "Computers";
  return group === "hub" ? "Settings" : groupTitle(group);
}

export type OneTimeContext = {
  csrf?: string;
  passwordless?: boolean;
  fastActs?: readonly string[];
  localStepUp?: string | null;
  sso?: { label: string; fresh: boolean } | null;
  returnTo?: string;
};

function resolveCtx(ctx: OneTimeContext = {}) {
  const store = requestContext.getStore();
  return {
    csrf: ctx.csrf ?? store?.csrf ?? "",
    passwordless: ctx.passwordless ?? store?.passwordless === true,
    fastActs: ctx.fastActs ?? store?.fastActs ?? [],
    localStepUp: ctx.localStepUp !== undefined ? ctx.localStepUp : (store?.localStepUp ?? null),
    sso: ctx.sso !== undefined ? ctx.sso : (store?.sso ?? null),
    returnTo: ctx.returnTo ?? store?.returnTo ?? "/",
  };
}

function renderShell(
  opts: { group: SettingsGroup | "general" | "computers"; title: string; lead?: string; backHref?: string },
  children: ReactNode[],
): ReactElement {
  const backLabel = shellBackLabel(opts.group);
  return h(
    "div",
    { className: "k-settings" },
    h(
      "div",
      { className: "k-shead" },
      opts.backHref
        ? h("p", { className: "k-sback" }, h("a", { className: "k-link", href: opts.backHref }, `‹ ${backLabel}`))
        : null,
      h("h1", { className: "k-stitle" }, opts.title),
      opts.lead ? h("p", { className: "k-slead" }, opts.lead) : null,
    ),
    h("div", { className: "k-sbody" }, ...children),
  );
}

function renderSection(
  id: string,
  title: string,
  children: ReactNode[],
  opts: { state?: string; lead?: string } = {},
): ReactElement {
  return h(
    "section",
    { className: "k-ssec", id, "aria-labelledby": `${id}-h` },
    h(
      "div",
      { className: "k-ssec-h" },
      h(
        "h2",
        { className: "k-ssec-t", id: `${id}-h` },
        title,
        opts.state ? h("span", { className: "k-ssec-state" }, opts.state) : null,
      ),
      opts.lead ? h("p", { className: "k-ssec-lead" }, opts.lead) : null,
    ),
    h("div", { className: "k-ssec-b" }, ...children),
  );
}

function renderFacts(rows: ReadonlyArray<{ label: string; value: string; mono?: boolean }>): ReactElement {
  return h(
    "dl",
    { className: "k-facts" },
    ...rows.map((row, idx) =>
      h(
        Fragment,
        { key: idx },
        h("dt", null, row.label),
        h("dd", null, row.mono ? h("code", { className: "k-mono" }, row.value) : row.value),
      ),
    ),
  );
}

function renderField(field: SettingsFieldSpec): ReactElement | null {
  if (field.kind === "note") {
    return h(
      "p",
      { className: "k-note" },
      field.text,
      field.code ? h(Fragment, null, " ", h("code", { className: "k-mono" }, field.code)) : null,
    );
  }
  if (field.kind === "facts") {
    return renderFacts(field.rows);
  }
  if (field.kind === "secret") {
    return h(
      "div",
      { className: "k-frow" },
      h("label", { className: "k-frow-k", htmlFor: field.id }, field.label),
      h(
        "div",
        { className: "k-frow-v" },
        h("input", {
          className: "k-input",
          id: field.id,
          type: "password",
          name: field.name,
          required: field.required,
          placeholder: field.placeholder,
          autoComplete: "off",
          "data-so-secret": "",
          "data-1p-ignore": "",
          "data-lpignore": "true",
          "data-bwignore": "",
          "data-form-type": "other",
          "aria-label": field.label,
        }),
        field.hint ? h("p", { className: "k-frow-h" }, field.hint) : null,
      ),
    );
  }
  if (field.kind === "input") {
    return h(
      "div",
      { className: "k-frow" },
      h("label", { className: "k-frow-k", htmlFor: field.id }, field.label),
      h(
        "div",
        { className: "k-frow-v" },
        h("input", {
          className: "k-input",
          id: field.id,
          name: field.name,
          type: field.type ?? "text",
          defaultValue: field.value,
          placeholder: field.placeholder,
          required: field.required,
          min: field.min,
          max: field.max,
          step: field.step,
          "aria-label": field.label,
        }),
        field.hint ? h("p", { className: "k-frow-h" }, field.hint) : null,
      ),
    );
  }
  if (field.kind === "textarea") {
    return h(
      "div",
      { className: "k-frow k-frow-wide" },
      h("label", { className: "k-frow-k", htmlFor: field.id }, field.label),
      h(
        "div",
        { className: "k-frow-v" },
        h("textarea", {
          className: field.mono ? "k-textarea k-mono" : "k-textarea",
          id: field.id,
          name: field.name,
          defaultValue: field.value,
          placeholder: field.placeholder,
          rows: field.rows,
          required: field.required,
          "aria-label": field.label,
        }),
        field.hint ? h("p", { className: "k-frow-h" }, field.hint) : null,
      ),
    );
  }
  if (field.kind === "select") {
    return h(
      "div",
      { className: "k-frow" },
      h("label", { className: "k-frow-k", htmlFor: field.id }, field.label),
      h(
        "div",
        { className: "k-frow-v" },
        h(
          "select",
          {
            className: "k-select",
            id: field.id,
            name: field.name,
            defaultValue: field.current,
            "aria-label": field.label,
          },
          ...field.items.map(([val, lbl]) => h("option", { key: val, value: val }, lbl)),
        ),
        field.hint ? h("p", { className: "k-frow-h" }, field.hint) : null,
      ),
    );
  }
  if (field.kind === "switch") {
    return h(
      "div",
      { className: "k-frow k-frow-inline" },
      h("span", { className: "k-frow-k" }, field.label),
      h(
        "div",
        { className: "k-frow-v" },
        h(
          "label",
          { className: "k-switch" },
          h("input", {
            type: "checkbox",
            id: field.id,
            name: field.name,
            defaultChecked: field.on,
            value: field.value ?? "1",
          }),
          h("span", null, field.switchLabel ?? field.label),
        ),
        field.hint ? h("p", { className: "k-frow-h" }, field.hint) : null,
      ),
    );
  }
  if (field.kind === "radios") {
    return h(
      "div",
      { className: "k-frow k-frow-wide" },
      h("span", { className: "k-frow-k" }, field.legend),
      h(
        "div",
        { className: "k-frow-v" },
        h(
          "fieldset",
          { className: "k-radios" },
          h("legend", { className: "k-sr" }, field.legend),
          ...field.items.map((item) =>
            h(
              "label",
              { key: item.value, className: "k-radio" },
              h("input", {
                type: "radio",
                name: field.name,
                value: item.value,
                defaultChecked: field.current === item.value,
              }),
              h(
                "span",
                null,
                h("b", null, item.label),
                item.text ? h("span", { className: "k-note" }, ` ${item.text}`) : null,
              ),
            ),
          ),
        ),
        field.hint ? h("p", { className: "k-frow-h" }, field.hint) : null,
      ),
    );
  }
  // A one-time secret page has no theme buttons or colour picker.
  if (field.kind === "segment" || field.kind === "color" || field.kind === "row" || field.kind === "disclose" || field.kind === "status") return null;
  return h(
    "div",
    { className: "k-frow k-frow-wide" },
    h("span", { className: "k-frow-k" }, field.label),
    h(
      "div",
      { className: "k-frow-v" },
      h(
        "div",
        { className: "k-sopts" },
        ...field.items.map((item) =>
          h(
            "label",
            { key: item.value, className: "k-sopt" },
            h("input", {
              type: "checkbox",
              name: field.name,
              value: item.value,
              defaultChecked: item.checked,
            }),
            h("span", null, h("b", null, item.label), item.sub ? ` ${item.sub}` : null),
          ),
        ),
      ),
      field.hint ? h("p", { className: "k-frow-h" }, field.hint) : null,
    ),
  );
}

function renderStepUpField(
  proof: string,
  formId: string | undefined,
  ctx: ReturnType<typeof resolveCtx>,
): ReactElement | null {
  const row = proofRowOf(proof);
  if (!row || row.field === null || row.proof === "none") return null;
  if (row.fastAct !== undefined && ctx.fastActs.includes(row.fastAct)) return null;
  const typedOnly = isTypedOnlyProof(row);
  if (ctx.localStepUp !== null && !typedOnly) {
    return h(
      "p",
      { className: "k-note", "data-local-step-up": "" },
      h("a", { className: "k-link", href: ctx.localStepUp }, "Set a password"),
      " to continue.",
    );
  }
  if (row.proof === "step-up" && ctx.passwordless && !typedOnly) {
    return null;
  }
  if (!typedOnly && ctx.sso !== null) {
    const confirmHref = `/login/sso?reauth=1&return=${encodeURIComponent(ctx.returnTo)}`;
    return h(
      Fragment,
      null,
      h("input", { type: "hidden", name: row.field, value: "" }),
      ctx.sso.fresh
        ? h("span", { className: "sso-step-up", "data-sso-step-up": "confirmed" }, `Confirmed with ${ctx.sso.label}`)
        : h("a", { className: "sso-step-up", "data-sso-step-up": "confirm", href: confirmHref }, `Confirm with ${ctx.sso.label}`),
    );
  }
  const inputId = formId ? `${formId}-proof` : `proof-${proof}`;
  return h(
    "div",
    { className: "k-field" },
    h("label", { className: "k-label", htmlFor: inputId }, "Your Toolroll password"),
    h("input", {
      className: "k-input",
      id: inputId,
      type: "password",
      name: row.field,
      autoComplete: "current-password",
      required: true,
    }),
  );
}

function renderSettingsForm(form: SettingsFormSpec, ctx: ReturnType<typeof resolveCtx>): ReactElement {
  const hiddenInputs = [
    ...(ctx.csrf !== "" ? [h("input", { key: "__csrf", type: "hidden", name: "csrf", value: ctx.csrf })] : []),
    ...Object.entries(form.hidden ?? {}).map(([k, v]) =>
      h("input", { key: k, type: "hidden", name: k, value: v }),
    ),
  ];
  const save = form.save === undefined ? { label: "Save", variant: "primary" as const } : form.save;
  const proofRow = form.proof ? proofRowOf(form.proof) : undefined;

  if (!form.proof || !proofRow) {
    return h(
      "form",
      { method: "post", action: form.action, id: form.id },
      ...hiddenInputs,
      ...form.fields.map((f, idx) => h(Fragment, { key: idx }, renderField(f))),
      form.note ? h("p", { className: "k-note" }, form.note) : null,
      save
        ? h(
            "div",
            { className: "k-acts" },
            h(
              "button",
              {
                className: `k-btn ${save.variant ? `k-btn-${save.variant}` : "k-btn-primary"}${save.sm ? " k-btn-sm" : ""}`,
                type: "submit",
              },
              save.label,
            ),
          )
        : null,
    );
  }

  return h(
    "form",
    {
      method: "post",
      action: form.action,
      id: form.id,
      className: "k-sform",
      "data-k-sform": form.proof,
      "data-k-gate": form.gate ? "1" : undefined,
      "data-k-native": form.native ? "1" : undefined,
      "data-k-download": form.download ? "1" : undefined,
      "data-k-confirm": form.confirm,
    },
    ...hiddenInputs,
    ...form.fields.map((f, idx) => h(Fragment, { key: idx }, renderField(f))),
    h("div", { className: "k-sproof", "data-k-proof": "" }, renderStepUpField(form.proof, form.id, ctx)),
    form.note ? h("p", { className: "k-note" }, form.note) : null,
    h(
      "div",
      { className: "k-ssave" },
      form.said ? h("span", { className: "k-ssave-said" }, form.said) : null,
      save
        ? h(
            "button",
            {
              className: `k-btn ${save.variant ? `k-btn-${save.variant}` : "k-btn-primary"}${save.sm ? " k-btn-sm" : ""}`,
              type: "submit",
              "data-k-save": "",
            },
            save.label,
          )
        : null,
      h("p", { className: "k-ssave-err", id: form.id ? `${form.id}-err` : undefined }, h("span", { role: "alert" })),
    ),
  );
}

/** Render static React markup wrapped in `reactMarkup(...)` with zero script tags. */
export function renderOneTimeReactMarkup(element: ReactElement): Html {
  return html`${reactMarkup(renderToStaticMarkup(element))}`;
}

/**
 * Build a forceSensitive: true Screen (served through sendScreen -> focusDocument with zero workspace.js
 * and automatic KEY_FILL_SCRIPT injection when the mutation key is required).
 */
export function renderOneTimeSecretScreen(
  title: string,
  element: ReactElement,
  options: {
    chrome?: Chrome | undefined;
    sensitive?: boolean | undefined;
    functional?: { script: string; fetches?: boolean } | undefined;
  } = {},
): Screen {
  const body = renderOneTimeReactMarkup(element);
  return screen(title, body, {
    ...(options.chrome !== undefined ? { chrome: options.chrome } : {}),
    forceSensitive: true,
    ...(options.sensitive !== undefined ? { sensitive: options.sensitive } : {}),
    ...(options.functional !== undefined ? { functional: options.functional } : {}),
  });
}

/**
 * Shared typed React+SSR Screen builder for Settings, Phone, Sessions, People, and Caps routes.
 * Keeps `screen()` calls out of route files.
 */
export function settingsViewScreen(
  title: string,
  view: SettingsBrowserView,
  options: {
    chrome?: Chrome | undefined;
    sensitive?: boolean | undefined;
    functional?: { script?: string; fetches?: boolean; app?: ReadonlyArray<{ kind: "hub-anchor" }> } | undefined;
  } = {},
): Screen {
  const nav = view.kind === "settings-home" ? undefined : requestContext.getStore()?.settingsNav?.();
  return screen(title, html``, {
    ...(options.chrome !== undefined ? { chrome: options.chrome } : {}),
    ...(options.sensitive ? { sensitive: true } : {}),
    ...(options.functional !== undefined ? { functional: options.functional as NonNullable<Screen["functional"]> } : {}),
    workspace: { view: nav ? { ...view, nav } : view },
  });
}

/** Static scriptless one-time token screen (API tokens in sessions, runner tokens in fleet/computers). */
export function oneTimeTokenScreen(options: {
  chrome?: Chrome | undefined;
  group?: SettingsGroup | "general" | "computers";
  title: string;
  lead?: string;
  sectionId?: string;
  sectionTitle?: string;
  token: string;
  tokenAttr?: string;
  facts?: ReadonlyArray<{ label: string; value: string; mono?: boolean }>;
  note: string;
  command?: { label?: string; code: string };
  backHref: string;
  backLabel: string;
}): Screen {
  const tokenProps: Record<string, unknown> = { className: "k-secret-val" };
  if (options.tokenAttr !== undefined) tokenProps[options.tokenAttr] = "";
  const doc = renderShell(
    {
      group: options.group ?? "access",
      title: options.title,
      ...(options.lead !== undefined ? { lead: options.lead } : {}),
      backHref: options.backHref,
    },
    [
      renderSection(
        options.sectionId ?? "one-time-token",
        options.sectionTitle ?? "Shown once, so copy it now",
        [
          h("p", tokenProps, options.token),
          options.facts && options.facts.length > 0 ? renderFacts(options.facts) : null,
          options.command
            ? h(
                "div",
                null,
                options.command.label ? h("p", { className: "k-note" }, options.command.label) : null,
                h("pre", { className: "k-mono" }, options.command.code),
              )
            : null,
          h("p", { className: "k-note" }, options.note),
          h(
            "div",
            { className: "k-acts" },
            h("a", { className: "k-btn k-btn-tinted k-btn-sm", href: options.backHref }, options.backLabel),
          ),
        ],
      ),
    ],
  );
  return renderOneTimeSecretScreen(options.title, doc, { chrome: options.chrome, sensitive: true });
}

/** Static scriptless one-time invite screen (POST /people/invite — includes /join/<token>). */
export function oneTimeInviteScreen(options: {
  chrome?: Chrome | undefined;
  link: string;
  approver: boolean;
  projects: string;
  expires: string;
}): Screen {
  const doc = renderShell(
    { group: "access", title: "Invite link", backHref: "/people" },
    [
      renderSection("invite-link", "Shown once, so copy it now", [
        h("p", { className: "k-secret-val" }, options.link),
        h(
          "p",
          { className: "k-note" },
          `Send it to one person. It works once, lets them ${options.approver ? "manage and approve work" : "read work"} in ${options.projects}, and expires ${options.expires}. Cancel it any time on People.`,
        ),
        h(
          "div",
          { className: "k-acts" },
          h("a", { className: "k-btn k-btn-tinted k-btn-sm", href: "/people" }, "Back to People"),
        ),
      ]),
    ],
  );
  return renderOneTimeSecretScreen("Invite link", doc, { chrome: options.chrome, sensitive: true });
}

/** Static scriptless webhook signing secret screen (POST /settings/monitoring). */
export function oneTimeSigningSecretScreen(options: {
  chrome?: Chrome | undefined;
  webhookUrl: string;
  secret: string;
}): Screen {
  const doc = renderShell(
    { group: "system", title: "Signing secret", lead: "Shown once, so copy it now.", backHref: "/settings/monitoring" },
    [
      renderSection("signing-secret", "Webhook signing secret", [
        renderFacts([{ label: "Webhook", value: options.webhookUrl, mono: true }]),
        h("p", { className: "k-secret-val" }, options.secret),
        h(
          "p",
          { className: "k-note" },
          "Toolroll signs each delivery with HMAC-SHA256 in the ",
          h("code", { className: "k-mono" }, "X-Toolroll-Signature"),
          " header. Save this secret now; it is never shown again.",
        ),
        h(
          "div",
          { className: "k-acts" },
          h("a", { className: "k-btn k-btn-tinted k-btn-sm", href: "/settings/monitoring" }, "Back to Monitoring"),
        ),
      ]),
    ],
  );
  return renderOneTimeSecretScreen("Signing secret", doc, { chrome: options.chrome, sensitive: true });
}

/** Static scriptless chat app pairing code screen (Slack, Teams, Discord, Telegram). */
export function oneTimeChatPairScreen(options: {
  chrome?: Chrome | undefined;
  app: "slack" | "teams" | "discord" | "telegram";
  title: string;
  code: string;
  instruction: string;
  backHref: string;
  backLabel: string;
  extraNote?: string | null;
}): Screen {
  const doc = renderShell(
    { group: "alerts", title: options.title, lead: "Shown once for your pairing.", backHref: options.backHref },
    [
      renderSection(`${options.app}-pair-code`, "Your pairing code", [
        h("p", { className: "k-secret-val" }, options.code),
        h("p", null, h("code", { className: "k-scode" }, `/pair ${options.code}`)),
        h("p", { className: "k-note" }, options.instruction),
        options.extraNote ? h("p", { className: "k-note" }, options.extraNote) : null,
        h(
          "div",
          { className: "k-acts" },
          h("a", { className: "k-btn k-btn-tinted k-btn-sm", href: options.backHref }, options.backLabel),
        ),
      ]),
    ],
  );
  return renderOneTimeSecretScreen(options.title, doc, { chrome: options.chrome, sensitive: true });
}

/** Static scriptless phone pairing QR screen (POST /settings/phone/pair) with live PHONE_PAIRING_SCRIPT. */
export function oneTimePhonePairScreen(options: {
  chrome?: Chrome | undefined;
  pairSessionId: string;
  thisMac: string;
  ThisMac: string;
  leftMs: number;
  qrSvg: { dim: number; path: string };
  moveProjects?: { id: string; path: string }[];
  qrPayload: string;
  setsUpApprovals: boolean;
  script: string;
  ctx?: OneTimeContext;
}): Screen {
  const ctx = resolveCtx(options.ctx);
  const csrfInput = () =>
    ctx.csrf !== "" ? h("input", { type: "hidden", name: "csrf", value: ctx.csrf }) : null;
  const cancelForm = h(
    "form",
    { method: "post", action: "/settings/phone/cancel" },
    csrfInput(),
    h("input", { type: "hidden", name: "pairing", value: options.pairSessionId }),
    h("button", { type: "submit", className: "k-btn k-btn-tinted k-btn-sm" }, h("span", { className: "k-face" }, "Cancel")),
  );
  const confirmForm = h(
    "form",
    { method: "post", action: "/settings/phone/confirm" },
    csrfInput(),
    h("input", { type: "hidden", name: "pairing", value: options.pairSessionId }),
    options.setsUpApprovals ? h("input", { type: "hidden", name: "setup", value: "1" }) : null,
    h("button", { type: "submit", className: "k-btn k-btn-primary k-btn-sm" }, h("span", { className: "k-face" }, "Codes match — pair")),
  );
  const expiresNote = h("p", { className: "k-note", "data-phone-expires": "" }, "This code works once, for 5 minutes.");

  const doc = renderShell(
    {
      group: "access",
      title: "Devices",
      backHref: "/settings/access",
    },
    [
      renderSection("phone-pair", "Pair a device", [
        h(
          "div",
          {
            id: "phone-pairing",
            className: "k-phone-pairing",
            "data-one-time-secret": "",
            "data-pairing": options.pairSessionId,
            "data-left-ms": String(options.leftMs),
            "data-shown": "scan",
          },
          h(
            "div",
            { "data-view": "scan" },
            h(
              "ol",
              { className: "k-phone-steps" },
              h("li", null, "Open the Toolroll app on your iPhone and tap ", h("strong", null, "Pair with your Mac"), "."),
              h("li", null, `Scan this code. ${options.ThisMac} then shows a short code to compare.`),
            ),
            h(
              "figure",
              { className: "k-phone-qr" },
              h(
                "svg",
                {
                  xmlns: "http://www.w3.org/2000/svg",
                  viewBox: `0 0 ${options.qrSvg.dim} ${options.qrSvg.dim}`,
                  shapeRendering: "crispEdges",
                  role: "img",
                  "aria-label": "Pairing code for the Toolroll iPhone app",
                },
                h("rect", { width: String(options.qrSvg.dim), height: String(options.qrSvg.dim), fill: "#fff" }),
                h("path", { d: options.qrSvg.path, fill: "#000" }),
              ),
            ),
            h(
              "details",
              { className: "k-phone-paste" },
              h("summary", { className: "k-note" }, "Pair a Mac or copy the code"),
              h("p", null, "On the sending Mac, open Devices → Add Mac and paste this private code."),
              h("textarea", { readOnly: true, rows: 5, "aria-label": "Pairing code", defaultValue: options.qrPayload }),
            ),
            expiresNote,
            h("p", { className: "k-note" }, "Treat this code like your password: anyone who scans it before you can try to pair."),
            h("noscript", null, h("p", { className: "k-note" }, "After you scan it, ", h("a", { className: "k-link", href: "/settings/phone#phone-pair" }, "check if your iPhone is ready"), ".")),
            h("div", { className: "k-acts" }, cancelForm),
          ),
          h(
            "div",
            { "data-view": "code", hidden: true },
            h("p", { className: "k-note", "data-phone-device": "" }, "Your iPhone should be showing this code:"),
            h(
              "p",
              { className: "k-phone-code" },
              h("span", { "aria-hidden": "true", "data-phone-code": "" }, ""),
              h("span", { className: "k-sr", "data-phone-code-spoken": "" }, ""),
            ),
            h("p", { className: "k-note" }, "Confirm only if both devices show the same code."),
            h("div", { "data-mac-confirm": "", hidden: true },
              options.moveProjects?.length ? h("form", { method: "post", action: "/settings/phone/confirm" },
                csrfInput(), h("input", { type: "hidden", name: "pairing", value: options.pairSessionId }),
                h("p", { className: "k-phone-wait" }, "Choose a project"),
                h("div", { className: "k-mac-projects" }, ...options.moveProjects.map(p =>
                  h("label", { key: p.id, className: "k-opt" },
                    h("input", { type: "radio", name: "macProject", required: true, value: p.id }),
                    h("span", null, p.path)))),
                h("p", { className: "k-note" }, "This device can transfer Git changes, read and reply to chats it moves, and start agents here using your account without asking again."),
                h("button", { type: "submit", className: "k-btn k-btn-primary" }, h("span", { className: "k-face" }, "Allow moves and automatic starts"))
              ) : h("p", null, "Connect an eligible project on this Mac first.")),
            expiresNote,
            h("div", { className: "k-acts" }, h("div", { "data-phone-confirm": "" }, confirmForm), cancelForm),
            options.setsUpApprovals
              ? h("p", { className: "k-note", "data-phone-confirm": "" }, "Confirming also lets this iPhone set up its passkey for approvals in the next 5 minutes.")
              : null,
          ),
          h(
            "div",
            { "data-view": "confirming", hidden: true },
            h("p", { className: "k-phone-wait", role: "status" }, "Saving the pairing…"),
          ),
          h(
            "div",
            { "data-view": "finishing", hidden: true },
            h("p", { className: "k-phone-wait", role: "status" }, "Finishing on the iPhone…"),
            h("p", { className: "k-note" }, "Keep the Toolroll app open until it says it's paired."),
          ),
        ),
      ]),
    ],
  );
  return renderOneTimeSecretScreen("Phone", doc, {
    chrome: options.chrome,
    sensitive: true,
    functional: { script: options.script, fetches: true },
  });
}

/** Static scriptless settings change document screen (GET /settings/change/:id & register-computer). */
export function oneTimeChangeDocScreen(options: {
  chrome?: Chrome | undefined;
  group?: SettingsGroup | "general" | "computers";
  title: string;
  lead?: string;
  sectionId: string;
  sectionTitle?: string;
  backHref: string;
  problem?: string | null;
  paragraphs?: readonly string[];
  notes?: readonly string[];
  bullets?: readonly string[];
  facts?: ReadonlyArray<{ label: string; value: string; mono?: boolean }>;
  secretReveal?: { label: string; value: string; note: string } | null;
  form?: SettingsFormSpec | null;
  cancelHref?: string | null;
  cancelLabel?: string;
  ctx?: OneTimeContext;
}): Screen {
  const ctx = resolveCtx(options.ctx);
  const doc = renderShell(
    {
      group: options.group ?? "general",
      title: options.title,
      ...(options.lead !== undefined ? { lead: options.lead } : {}),
      backHref: options.backHref,
    },
    [
      options.problem ? h("p", { className: "k-notice", role: "alert" }, options.problem) : null,
      renderSection(options.sectionId, options.sectionTitle ?? options.title, [
        ...(options.paragraphs ?? []).map((text, idx) => h("p", { key: `p-${idx}` }, text)),
        options.facts && options.facts.length > 0 ? renderFacts(options.facts) : null,
        options.bullets && options.bullets.length > 0
          ? h("ul", null, ...options.bullets.map((item, idx) => h("li", { key: idx }, item)))
          : null,
        ...(options.notes ?? []).map((text, idx) => h("p", { key: `n-${idx}`, className: "k-note" }, text)),
        options.secretReveal
          ? h(
              "div",
              null,
              h("p", { className: "k-note" }, options.secretReveal.label),
              h("p", { className: "k-secret-val" }, options.secretReveal.value),
              h("p", { className: "k-note" }, options.secretReveal.note),
            )
          : null,
        options.form ? renderSettingsForm(options.form, ctx) : null,
        options.cancelHref
          ? h(
              "div",
              { className: "k-acts" },
              h("a", { className: "k-btn k-btn-ghost", href: options.cancelHref }, options.cancelLabel ?? "Cancel"),
            )
          : null,
      ]),
    ],
  );
  return renderOneTimeSecretScreen(options.title, doc, { chrome: options.chrome, sensitive: true });
}
