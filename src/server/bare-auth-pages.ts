/**
 * Chromeless sign-in, sign-up, join, reconnect, password-set, wrong-host, and
 * server-error pages extracted from `src/server/render-people.ts`, rendered via
 * `bareDocument` / `bareOutPage` (`src/server/bare-document.ts`).
 */
import { attributes, html, joinHtml, postForm, type AttributeValue, type Html, type HtmlValue } from "../html.js";
import { projectName } from "../project.js";
import {
  SIGNUP_PASSWORD_MIN,
  type InviteTerms,
  type JoinProblem,
  type PasswordSetProblem,
  type SignupProblem,
} from "../settings-data.js";
import { bareOutPage } from "./bare-document.js";
import type { LoginHelp } from "./login-help.js";
import { PASSKEY_LOGIN_SCRIPT } from "./passkey-login-script.js";

function btn(label: string, options: { variant?: "primary" | "tinted" | "ghost"; href?: string; type?: "button" | "submit"; className?: string } = {}): Html {
  const cls = `k-btn k-btn-${options.variant ?? "tinted"}${options.className ? ` ${options.className}` : ""}`;
  const face = html`<span class="k-face">${label}</span>`;
  return options.href !== undefined
    ? html`<a class="${cls}" href="${options.href}">${face}</a>`
    : html`<button class="${cls}" type="${options.type ?? "button"}">${face}</button>`;
}
const disclose = (summary: string, body: HtmlValue): Html => html`<details class="k-disclose"><summary>${summary}</summary>${body}</details>`;
const facts = (rows: ReadonlyArray<readonly [string, HtmlValue]>): Html =>
  html`<dl class="k-facts">${rows.map(([k, v]) => html`<dt>${k}</dt><dd>${v}</dd>`)}</dl>`;
const notice = (text: HtmlValue): Html =>
  html`<p class="k-notice" role="alert"><svg class="k-i k-i-sm" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><circle cx="12" cy="12" r="9"/><path d="M12 8v5"/><path d="M12 16.5v.5"/></svg><span>${text}</span></p>`;
function outField(options: { id: string; label: string; name: string; type?: "text" | "password"; value?: string; hint?: string; error?: string | null; attrs?: Readonly<Record<string, AttributeValue>> }): Html {
  const describedBy = [options.hint ? `${options.id}-hint` : null, options.error ? `${options.id}-err` : null].filter(Boolean).join(" ");
  const control = html`<input class="k-input" id="${options.id}" name="${options.name}" type="${options.type ?? "text"}"${attributes({
    value: options.value, "aria-invalid": options.error ? "true" : undefined, "aria-describedby": describedBy || undefined, ...(options.error ? { autofocus: true } : {}), ...options.attrs,
  })}>`;
  return html`<div class="k-field"><label class="k-label" for="${options.id}">${options.label}</label>${control}\
${options.hint ? html`<p class="k-hint" id="${options.id}-hint">${options.hint}</p>` : ""}${options.error ? html`<p class="k-err" id="${options.id}-err" role="alert">${options.error}</p>` : ""}</div>`;
}

export {
  type InviteTerms,
  type JoinProblem,
  type PasswordSetProblem,
  type SignupProblem,
};

const ACCESS_WORDS = { approver: ["Can manage and approve", "Create, manage and approve work."], viewer: ["Can view", "Read work and results."] } as const;

/** An expiry as a person reads it: "Thu 5 Nov, 10:42". */
function expiryWords(iso: string): string {
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return iso.slice(0, 16).replace("T", " ");
  return at.toLocaleString("en-GB", { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
}

export function joinFormPage(token: string, problem: JoinProblem | null, name: string, terms: InviteTerms | null = null): Html {
  const [access, accessLine] = terms === null ? [null, null] : ACCESS_WORDS[terms.role];
  const grants =
    terms === null
      ? ""
      : facts([
          ["Your access", html`${access} · <span class="k-muted">${accessLine}</span>`],
          ["Projects", terms.projects === null ? "Every project" : terms.projects.length === 0 ? "None yet" : terms.projects.map(one => projectName(one)).join(", ")],
          ["Expires", `${expiryWords(terms.expiresAt)} · works once`],
        ]);
  const form = postForm(
    `/join/${token}`,
    joinHtml([
      outField({
        id: "join-name",
        label: "Choose a username",
        name: "name",
        value: name,
        error: problem?.field === "name" ? problem.text : null,
        attrs: { autocomplete: "username", autocapitalize: "none", spellcheck: "false", required: true, ...(problem === null ? { autofocus: true } : {}) },
      }),
      outField({
        id: "join-password",
        label: "Choose a password",
        name: "password",
        type: "password",
        hint: "At least 8 characters.",
        error: problem?.field === "password" ? problem.text : null,
        attrs: { autocomplete: "new-password" },
      }),
      btn("Join", { variant: "primary", type: "submit", className: "k-wide" }),
    ]),
    { signedOut: true, attrs: { class: "k-form" } },
  );
  return bareOutPage("Join Toolroll", {
    brandHref: "/login",
    title: "Join Toolroll",
    sub: terms === null ? "You were invited. Choose a username and a password to sign in." : html`<b>${terms.mintedBy}</b> invited you. This is what the invite grants:`,
    body: joinHtml([grants, form]),
    foot: "This link works once, for you. Joining creates your own account; whoever runs this Toolroll can change what it can do later.",
  });
}

export function joinDeadPage(): Html {
  return bareOutPage("Join Toolroll", {
    brandHref: "/login",
    title: "This invite link can't be used",
    sub: "Links work once and expire. Ask the person who invited you for a fresh one.",
    body: html`<div class="k-acts">${btn("Sign in instead", { href: "/login" })}</div>`,
  });
}

function loginFoot(sso: { label: string; operatorsOnly: boolean } | null, help: LoginHelp): Html {
  const invite = html`No account? Ask whoever runs this Toolroll for an invite link.`;
  if (sso !== null || help.kind === "none") return invite;
  const reset = html`<code class="k-nowrap">toolroll password reset</code>`;
  const forgot =
    help.kind === "local"
      ? html`Signing in without a password works only on the computer running Toolroll. There, run <code class="k-nowrap">toolroll open --web</code>.${help.passwordSet !== false ? html` Forgot your password? Run ${reset} there.` : ""}`
      : help.savedAt === null
        ? html`Forgot your password? Run ${reset} on the computer running Toolroll.`
        : html`Forgot your password? On the computer running Toolroll, your first password is saved in <code data-saved-login>${joinHtml(help.savedAt.split("/").map((part, index) => (index === 0 ? html`${part}` : html`/<wbr>${part}`)))}</code> (until you change it). Changed it and forgot? Run ${reset} there.`;
  return html`<span data-login-help="${help.kind}">${forgot}</span><br>${invite}`;
}

export function loginPage(
  problem: HtmlValue | null,
  returnTo = "/",
  sso: { label: string; operatorsOnly: boolean } | null = null,
  help: LoginHelp = { kind: "password", savedAt: null },
  /** Offer a passkey: the page carries its one script under this nonce. Hidden until the script finds the browser able. */
  passkeyNonce: string | null = null,
): Html {
  const form = postForm(
    "/login",
    joinHtml([
      outField({
        id: "login-name",
        label: "Username",
        name: "name",
        attrs: { autocomplete: passkeyNonce === null ? "username" : "username webauthn", autocapitalize: "none", spellcheck: "false", required: true, ...(sso === null ? { autofocus: true } : {}) },
      }),
      outField({ id: "login-password", label: "Password", name: "token", type: "password", attrs: { autocomplete: "current-password" } }),
      btn("Sign in", { variant: sso === null ? "primary" : "tinted", type: "submit", className: "k-wide" }),
    ]),
    { signedOut: true, returnTo: returnTo === "/" ? null : returnTo, attrs: { class: "k-form" } },
  );
  const passkey = passkeyNonce === null ? "" : html`<div data-passkey-login hidden>${postForm("/login/passkey", joinHtml([
    ...["credentialId", "clientDataJSON", "authenticatorData", "signature", "userHandle"].map(name => html`<input type="hidden" name="${name}">`),
    btn("Sign in with a passkey", { variant: "tinted", type: "submit", className: "k-wide" }),
    html`<p class="k-hint" role="status" data-passkey-said></p>`,
  ]), { signedOut: true, returnTo: returnTo === "/" ? null : returnTo, attrs: { class: "k-form" } })}</div>`;
  const body =
    sso === null
      ? joinHtml([problem === null ? "" : html`<div class="k-refusal">${notice(problem)}</div>`, form, passkey])
      : joinHtml([
          problem === null ? "" : html`<div class="k-refusal">${notice(problem)}</div>`,
          btn(`Sign in with ${sso.label}`, { variant: "primary", href: `/login/sso${returnTo === "/" ? "" : `?return=${encodeURIComponent(returnTo)}`}`, className: "k-wide" }),
          passkey,
          disclose(sso.operatorsOnly ? "Instance operators: use a password" : "Use a password", form),
        ]);
  return bareOutPage("Sign in · Toolroll", {
    ...(passkeyNonce === null ? {} : { live: { nonce: passkeyNonce, script: PASSKEY_LOGIN_SCRIPT } }),
    brandHref: "/login",
    title: "Sign in",
    body,
    foot: loginFoot(sso, help),
  });
}

export function reconnectPage(
  problem: string | null,
  returnTo: string,
  how: { kind: "password"; name: string } | { kind: "sso"; label: string } | { kind: "command" },
): Html {
  const back = returnTo === "/" ? null : returnTo;
  const body =
    how.kind === "command"
      ? html`<p>Run <code>toolroll --web</code> on this computer to reconnect.</p>`
      : how.kind === "sso"
        ? btn(`Sign in with ${how.label}`, { variant: "primary", href: `/login/sso${back === null ? "" : `?return=${encodeURIComponent(back)}`}`, className: "k-wide" })
        : postForm(
            "/login/rekey",
            joinHtml([
              outField({ id: "rekey-password", label: `Password for ${how.name}`, name: "token", type: "password", attrs: { autocomplete: "current-password", required: true, autofocus: true } }),
              btn("Reconnect", { variant: "primary", type: "submit", className: "k-wide" }),
            ]),
            { signedOut: true, returnTo: back, attrs: { class: "k-form" } },
          );
  return bareOutPage("Reconnect · Toolroll", {
    brandHref: "/",
    title: "Reconnect",
    body: joinHtml([problem === null ? "" : html`<div class="k-refusal">${notice(problem)}</div>`, body]),
    foot: html`Toolroll restarted, so this tab needs a fresh connection before it can make changes.`,
  });
}

export function passwordSetPage(view: { returnTo: string; problem: PasswordSetProblem | null }): Html {
  const problem = view.problem;
  const error = (field: "password" | "again"): string | null => (problem !== null && problem.field === field ? problem.text : null);
  const back = view.returnTo === "/" ? null : view.returnTo;
  const form = postForm(
    "/password/set",
    joinHtml([
      outField({
        id: "password-new",
        label: "Password",
        name: "password",
        type: "password",
        hint: `At least ${SIGNUP_PASSWORD_MIN} characters.`,
        error: error("password"),
        attrs: { autocomplete: "new-password", required: true, minlength: SIGNUP_PASSWORD_MIN, ...(problem === null ? { autofocus: true } : {}) },
      }),
      outField({
        id: "password-again",
        label: "Type it again",
        name: "again",
        type: "password",
        error: error("again"),
        attrs: { autocomplete: "new-password", required: true, minlength: SIGNUP_PASSWORD_MIN },
      }),
      btn("Set password", { variant: "primary", type: "submit", className: "k-wide" }),
    ]),
    { hidden: { next: back }, attrs: { class: "k-form" } },
  );
  return bareOutPage("Set a password · Toolroll", {
    brandHref: "/",
    title: "Set a password",
    sub: "Agents can work on their own, merge and release only after you set a password.",
    body: joinHtml([
      problem !== null && problem.field === null ? html`<div class="k-refusal">${notice(problem.text)}</div>` : "",
      form,
      html`<div class="k-acts">${btn("Not now", { variant: "ghost", href: view.returnTo, className: "k-wide" })}</div>`,
    ]),
  });
}

export function passwordAlreadySetPage(title: string, returnTo: string, signedIn = false): Html {
  return bareOutPage(`${title} · Toolroll`, {
    brandHref: "/",
    title,
    sub: signedIn ? "You're signed in with it." : "Sign in with it to continue.",
    body: html`<div class="k-acts">${signedIn
      ? btn("Continue", { variant: "primary", href: returnTo, className: "k-wide" })
      : btn("Sign in", { variant: "primary", href: returnTo === "/" ? "/login" : `/login?return=${encodeURIComponent(returnTo)}`, className: "k-wide" })}</div>`,
  });
}

export function wrongHostPage(facts: { opened: string | null; served: string; command: string | null }): Html {
  const code = (text: string) => html`<code>${text}</code>`;
  return html`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark"><title>Toolroll isn't set up for this address</title>
<style>
:root{color-scheme:light dark;--ground:#efefef;--paper:#fff;--ink:#171717;--muted:#666;--line:#e6e6e6;--soft:#f2f2f2}
@media (prefers-color-scheme:dark){:root{--ground:#0b0b0b;--paper:#161616;--ink:#ededed;--muted:#a1a1a1;--line:#262626;--soft:#1f1f1f}}
*{box-sizing:border-box}body{margin:0;min-height:100vh;display:grid;place-items:center;padding:24px 16px;background:var(--ground);color:var(--ink);
font:14px/1.6 ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif}
main{width:100%;max-width:520px;background:var(--paper);border:1px solid var(--line);border-radius:12px;padding:28px}
.mark{font-weight:600;letter-spacing:-.01em;color:var(--muted);margin:0 0 16px}h1{font-size:18px;line-height:1.375;margin:0 0 8px;letter-spacing:-.01em}
p{margin:0 0 12px}code{font:12.5px/1.5 ui-monospace,"SF Mono",Menlo,Consolas,monospace;background:var(--soft);border-radius:5px;padding:1px 5px;overflow-wrap:anywhere}
pre{margin:0 0 16px;background:var(--soft);border:1px solid var(--line);border-radius:8px;padding:12px 14px;white-space:pre-wrap;overflow-wrap:anywhere}pre code{background:none;padding:0}
.meta{color:var(--muted);font-size:13px;margin:0}
</style></head><body><main>
<p class="mark">Toolroll</p>
<h1>Toolroll isn't set up for this address</h1>
${facts.opened === null
    ? html`<p>It answers at ${code(facts.served)} on the computer running it.</p>`
    : html`<p>You opened it at ${code(facts.opened)}. It answers at ${code(facts.served)} on the computer running it.</p>`}
${facts.command === null ? "" : html`<p>To use this address, stop Toolroll (Ctrl-C) and start it again with:</p><pre><code>${facts.command}</code></pre>`}
<p class="meta">On that computer, ${code(`http://${facts.served}/`)} always works. Other addresses need your say-so, so no other website can reach it.</p>
</main></body></html>`;
}

const SIGNUP_NAME_PATTERN = "[A-Za-z0-9][A-Za-z0-9._\\-]{0,63}";

export function signupPage(problem: SignupProblem | string | null, attemptsLeft: number, typedName = ""): Html {
  const open = attemptsLeft > 0;
  const said: SignupProblem | null =
    typeof problem === "string"
      ? { field: null, text: problem }
      : problem ?? (open ? null : { field: null, text: "Too many wrong setup codes. Restart Toolroll to get a new code." });
  const field = open ? (said?.field ?? null) : null;
  const error = (which: SignupProblem["field"]): string | null => (field === which && said !== null ? said.text : null);
  const tries = attemptsLeft === 1 ? "1 try left" : `${attemptsLeft} tries left`;
  const pageProblem = !open || field === null ? (said === null ? "" : notice(said.text)) : "";
  const form = !open
    ? ""
    : postForm(
        "/signup",
        joinHtml([
          outField({
            id: "signup-code",
            label: "Setup code",
            name: "code",
            hint: `Printed in the terminal that started Toolroll. ${tries}.`,
            error: error("code"),
            attrs: { inputmode: "numeric", autocomplete: "one-time-code", autocapitalize: "none", spellcheck: "false", required: true, ...(field === null ? { autofocus: true } : {}) },
          }),
          outField({
            id: "signup-name",
            label: "Username",
            name: "name",
            value: typedName,
            hint: "Letters, digits, dots, dashes or underscores, starting with a letter or digit. Up to 64.",
            error: error("name"),
            attrs: { autocomplete: "username", autocapitalize: "none", spellcheck: "false", required: true, maxlength: 64, pattern: SIGNUP_NAME_PATTERN },
          }),
          outField({
            id: "signup-password",
            label: "Password",
            name: "password",
            type: "password",
            hint: `At least ${SIGNUP_PASSWORD_MIN} characters. You'll type it again to approve work.`,
            error: error("password"),
            attrs: { autocomplete: "new-password", required: true, minlength: SIGNUP_PASSWORD_MIN },
          }),
          btn("Create account", { variant: "primary", type: "submit", className: "k-wide" }),
        ]),
        { signedOut: true, attrs: { class: "k-form" } },
      );
  return bareOutPage("Create the first account · Toolroll", {
    brandHref: "/login",
    title: "Create the first account",
    sub: "This Toolroll has no accounts yet. The first one can approve work and invite others.",
    body: joinHtml([pageProblem, form]),
    foot: "Lost the code? Restart Toolroll and it prints a new one.",
  });
}

export function serverErrorPage(options: { updating: boolean; read: boolean; reference: string; at: Date; retry: string | null }): Html {
  if (options.updating) {
    return bareOutPage("Toolroll is updating", {
      title: "Toolroll is updating",
      sub: "Work that is running can finish. New work starts again after the update, usually within two minutes.",
      body: html`<div class="k-acts">${options.retry === null ? "" : btn("Try again", { variant: "primary", href: options.retry })}${btn("Go to Work", { href: "/" })}</div>`,
    });
  }
  return bareOutPage("Something went wrong", {
    title: "Something went wrong on our side",
    sub: options.read
      ? "Toolroll couldn't load this page. Nothing you did was lost, and nothing was approved or sent."
      : "Toolroll couldn't finish that. Open the page again to see what changed before you try again.",
    body: joinHtml([
      facts([
        ["Reference", html`<span class="k-mono">${options.reference}</span>`],
        ["When", options.at.toISOString().slice(0, 16).replace("T", " ")],
      ]),
      html`<div class="k-acts">${options.retry === null ? "" : btn("Try again", { variant: "primary", href: options.retry })}${btn("Go to Work", { href: "/" })}</div>`,
    ]),
    foot: "If it keeps happening, the reference helps whoever runs this Toolroll find it in the log.",
  });
}
