/**
 * The sign-in page's one script. It asks the browser for a passkey two ways — quietly, in the Username field's own
 * suggestions, and for a press of the button — and posts the answer through the page's form. Without it (or where the
 * browser has no passkeys) the button stays hidden and the password form works as it always did.
 */
export const PASSKEY_LOGIN_SCRIPT = `(() => {
  const box = document.querySelector("[data-passkey-login]"), form = box && box.querySelector("form");
  if (!form || !window.PublicKeyCredential || !navigator.credentials) return;
  const said = box.querySelector("[data-passkey-said]"), button = form.querySelector("button");
  const bytes = text => Uint8Array.from(atob(text.replace(/-/g, "+").replace(/_/g, "/")), one => one.charCodeAt(0));
  const text = value => btoa(String.fromCharCode(...new Uint8Array(value))).replace(/\\+/g, "-").replace(/\\//g, "_").replace(/=+$/, "");
  let waiting = null;
  const ask = async quiet => {
    if (waiting) waiting.abort();
    const mine = waiting = new AbortController();
    const answer = await fetch("/login/passkey/options", { method: "POST", credentials: "same-origin", headers: { accept: "application/json" }, signal: mine.signal });
    const asked = await answer.json();
    if (!answer.ok) throw new Error(asked.error);
    const got = await navigator.credentials.get({ ...(quiet ? { mediation: "conditional" } : {}), signal: mine.signal,
      publicKey: { challenge: bytes(asked.challenge), rpId: asked.rpId, userVerification: "required", allowCredentials: [] } });
    if (!got || waiting !== mine) return;
    const one = got.response, fields = { credentialId: text(got.rawId), clientDataJSON: text(one.clientDataJSON), authenticatorData: text(one.authenticatorData),
      signature: text(one.signature), userHandle: one.userHandle ? text(one.userHandle) : "" };
    for (const name of Object.keys(fields)) form.elements[name].value = fields[name];
    sent = true; // nothing is asked again while this answer is on its way
    form.submit();
  };
  // The quiet request outlives its challenge (two minutes), so it is asked again while the page is in view.
  let again = () => {}, pressed = false, sent = false;
  const quietly = async () => {
    if (!PublicKeyCredential.isConditionalMediationAvailable || !(await PublicKeyCredential.isConditionalMediationAvailable())) return;
    again = () => { if (!pressed && !sent && document.visibilityState === "visible") ask(true).catch(() => {}); };
    again();
    setInterval(again, 100000);
    document.addEventListener("visibilitychange", again);
  };
  form.addEventListener("submit", event => {
    event.preventDefault();
    pressed = true; button.disabled = true; said.textContent = "";
    ask(false).catch(error => { said.textContent = error && error.name === "NotAllowedError" ? "Cancelled. Try again, or use your password." : error && error.name === "AbortError" ? "" : (error && error.message) || "That didn't work. Use your password."; })
      .finally(() => { pressed = false; button.disabled = false; again(); });
  });
  addEventListener("pageshow", () => { sent = false; });
  box.hidden = false;
  quietly().catch(() => {});
})();`;
