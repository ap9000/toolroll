/** Settings → Passkeys: a person's own sign-in passkeys. Adding one asks for the password here, then the browser's own
 * prompt (Face ID, Touch ID, a PIN, 1Password); the server decides both steps (web-login-passkeys.ts). */
import React, { useContext, useState } from "react";
import { KButton, KDisclose, KFormRow, KInput, KNote, KSettingsShell } from "../ui/kit/index.js";
import { keyed } from "../mutation-key.js";
import { HiddenPostForm, KSettingsRecord, KSettingsSection, SettingsAnswer, SettingsSectionForm } from "./settings-form.js";
import { FormToken } from "../ui/index.js";
import type { PasskeysViewData } from "./settings-types.js";

const bytes = (text: string): ArrayBuffer => {
  const raw = atob(text.replace(/-/g, "+").replace(/_/g, "/")), out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i += 1) out[i] = raw.charCodeAt(i);
  return out.buffer;
};
const text = (value: ArrayBuffer): string => btoa(String.fromCharCode(...new Uint8Array(value))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

/** As the server keeps it (companion/store.ts cleanDeviceName). */
const NAME_MAX = 48;
type Started = { challenge: string; rpId: string; userId: string; userName: string; exclude: string[] };

function AddPasskey({ suggested }: { suggested: string }): React.ReactElement {
  const csrf = useContext(FormToken);
  const [busy, setBusy] = useState(false), [problem, setProblem] = useState<string | null>(null);
  const send = async <T,>(path: string, fields: Record<string, string>): Promise<T> => {
    const answer = await fetch(`/settings/passkeys/${path}`, {
      method: "POST", credentials: "same-origin", headers: keyed({ "content-type": "application/x-www-form-urlencoded", accept: "application/json" }),
      body: new URLSearchParams({ csrf, ...fields }).toString(),
    });
    const said = await answer.json().catch(() => ({})) as T & { error?: string };
    if (!answer.ok) throw new Error(said.error ?? "The passkey wasn’t added. Reload the page and try again.");
    return said;
  };
  const submit = async (event: React.FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    const form = event.currentTarget, typed = new FormData(form), label = String(typed.get("label") ?? "");
    if (typeof PublicKeyCredential === "undefined") return setProblem("This browser can’t make passkeys.");
    setBusy(true); setProblem(null);
    try {
      const started = await send<Started>("options", { password: String(typed.get("password") ?? "") });
      const made = await navigator.credentials.create({ publicKey: {
        challenge: bytes(started.challenge), rp: { id: started.rpId, name: "Toolroll" },
        user: { id: bytes(started.userId), name: started.userName, displayName: started.userName },
        pubKeyCredParams: [{ type: "public-key", alg: -7 }], attestation: "none", timeout: 120_000,
        authenticatorSelection: { residentKey: "required", requireResidentKey: true, userVerification: "required" },
        excludeCredentials: started.exclude.map(id => ({ type: "public-key" as const, id: bytes(id) })),
      } }) as PublicKeyCredential | null;
      if (made === null) throw new Error("No passkey was made.");
      const answer = made.response as AuthenticatorAttestationResponse;
      const added = await send<{ href: string }>("add", { credentialId: text(made.rawId), clientDataJSON: text(answer.clientDataJSON), attestationObject: text(answer.attestationObject), label });
      window.location.assign(added.href);
    } catch (error) {
      const name = error instanceof Error ? error.name : "";
      setProblem(name === "NotAllowedError" ? "Cancelled. Nothing was added." : name === "InvalidStateError" ? "This device already has a passkey for your account here." : error instanceof Error ? error.message : "The passkey wasn’t added.");
      setBusy(false);
    }
  };
  return (
    <form className="k-sform" data-add-passkey="" method="post" onSubmit={event => { void submit(event); }}>
      <KFormRow label="Name" hint="So you can tell it apart later."><KInput name="label" aria-label="Name" maxLength={NAME_MAX} required defaultValue={suggested} autoComplete="off" /></KFormRow>
      <KFormRow label="Toolroll password" hint="A passkey is a new way in, so this always asks."><KInput name="password" type="password" aria-label="Toolroll password" required autoComplete="current-password" /></KFormRow>
      <div className="k-ssave">
        <span className="k-ssave-said" />
        <KButton type="submit" variant="primary" disabled={busy} busy={busy && "Waiting for your device…"} label="Add a passkey" />
      </div>
      <div className="k-ssave-err">{problem === null ? null : <p className="k-notice" role="alert"><span>{problem}</span></p>}</div>
    </form>
  );
}

export function PasskeysView({ data, said, problem }: { data: PasskeysViewData; said: string | null; problem: string | null }): React.ReactElement {
  return (
    <KSettingsShell group="access" title="Passkeys" sub back="/settings/access" lead={data.offered === "yes" ? "Sign in with Face ID, Touch ID or your password manager instead of typing a password." : "Your passkeys for signing in to Toolroll."}>
      <SettingsAnswer said={said} problem={problem} />
      <KSettingsSection id="passkeys" title="Your passkeys">
        {data.keys.length === 0 ? <KNote>No passkeys yet.</KNote> : <div className="k-srecs">{data.keys.map(one => {
          const slug = one.id.slice(0, 12);
          return (
            <KSettingsRecord key={one.id} data-passkey={slug} title={one.label} sub={`Works at ${one.host} · added ${one.added}`} when={one.used === null ? "Never used" : `Last used ${one.used}`}>
              <KDisclose summary="Rename or remove">
                <HiddenPostForm className="k-sform" id={`rename-${slug}`} action="/settings/passkeys/rename" hiddenFields={{ credential: one.id }}>
                  <KFormRow label="Name"><KInput name="label" aria-label="Name" maxLength={NAME_MAX} required defaultValue={one.label} autoComplete="off" /></KFormRow>
                  <div className="k-ssave"><span className="k-ssave-said" /><KButton type="submit" variant="tinted" label="Rename" /></div>
                </HiddenPostForm>
                <KSettingsRecord title="Remove this passkey" sub="Signs out every browser that signed in with it." action={
                  <SettingsSectionForm form={{ id: `remove-${slug}`, proof: "passkey-remove", action: "/settings/passkeys/remove", native: true, hidden: { credential: one.id },
                    save: { label: "Remove", variant: "danger" }, confirm: `Remove ${one.label}`, fields: [] }} />} />
              </KDisclose>
            </KSettingsRecord>
          );
        })}</div>}
      </KSettingsSection>
      <KSettingsSection id="add-passkey" title="Add a passkey">
        {data.offered === "yes" ? <>
          <AddPasskey suggested={data.suggested} />
          <KNote>Your password keeps working. Changing it, or your access, turns your passkeys off; add them again after. Signing in with a passkey doesn’t count as typing your password.</KNote>
        </> : <KNote>{data.offered === "account"
          ? "Your account signs in another way, not with a Toolroll password, so it can’t use a passkey here."
          : "Passkeys work only at an https address with a name, and this page isn’t at one. If this Toolroll has one, open it there to add a passkey."}</KNote>}
      </KSettingsSection>
    </KSettingsShell>
  );
}
