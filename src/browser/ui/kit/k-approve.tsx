/** The approve control: password, one click or nothing, by the rules. Rules: src/design/KIT.md; same markup as src/server/kit.ts. */
import { useId, useRef, useState } from "react";
import type { FormEvent, ReactNode } from "react";
import { approvalAsk, approvalHow, termsOf, type ApprovalFacts, type ApprovalKind } from "../../../design/kit.js";
import { KActs } from "./k-acts.js";
import { KButton } from "./k-button.js";
import { KInput } from "./k-field.js";
import { KNotice } from "./k-notice.js";
import { KOverlay } from "./k-overlay.js";

/**
 * The button that approves one act. It asks for the password only when the rules say so (src/design/kit.ts
 * approvalAsk): a password popover anchored to the button, one click, or no button at all when a rule approves
 * automatically. `onApprove` gets the password typed (or null) and resolves to a refusal to show, or null.
 * The approval covers exactly what was shown: pass `terms` from the snapshot you will submit, never live fields.
 * The server proves the person again when the act arrives.
 */
export function KApprove({ kind, facts, label, terms, text, primary = true, docked, busy: busyLabel = "Starting…", onApprove, check }: {
  kind: ApprovalKind; facts: ApprovalFacts; label: string; terms: ReactNode; text?: ReactNode; primary?: boolean; docked?: boolean;
  /** The busy face while the act runs ("Starting…", "Confirming…"). */
  busy?: string;
  onApprove: (password: string | null, how: ReturnType<typeof approvalHow>) => Promise<string | null>;
  /** Runs first on a press: take and validate the snapshot the approval will cover. False opens nothing and posts
   * nothing (the page says why next to its fields). */
  check?: () => boolean;
}) {
  const ask = approvalAsk(kind, facts);
  const [trigger, setTrigger] = useState<HTMLElement | null>(null);
  const [busy, setBusy] = useState(false);
  const [refusal, setRefusal] = useState<string | null>(null);
  const pending = useRef(false);
  const fieldId = useId();
  const run = async (password: string | null): Promise<void> => {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setRefusal(null);
    try {
      const refused = await onApprove(password, approvalHow(kind, facts));
      setRefusal(refused);
      if (refused === null) setTrigger(null);
    } finally { pending.current = false; setBusy(false); }
  };
  if (ask === "automatic") return null;
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const value = new FormData(event.currentTarget).get("token");
    void run(typeof value === "string" ? value : "");
  };
  return <>
    <KButton variant={primary ? "primary" : "outline"} label={label} docked={docked === true} busy={busy && trigger === null ? busyLabel : false}
      aria-haspopup={ask === "password" ? "dialog" : undefined}
      data-approval-mode={ask}
      {...(primary ? { "data-ink-approve": "" } : {})}
      onClick={event => { if (!pressedByPerson(event) || pending.current || (check !== undefined && !check())) return; if (ask === "password") setTrigger(event.currentTarget); else void run(null); }} />
    {ask === "click" && refusal && <KNotice>{refusal}</KNotice>}
    {ask === "password" && trigger && <KOverlay kind="popover" title="Confirm with your password" trigger={trigger} onClose={() => { setTrigger(null); setRefusal(null); }}>
      {text && <p>{text}</p>}
      <p className="k-pop-terms">{terms}</p>
      <form className="k-field" onSubmit={submit}>
        <label className="k-label" htmlFor={fieldId}>Your password</label>
        <KInput id={fieldId} type="password" name="token" autoComplete="current-password" required autoFocus aria-describedby={`${fieldId}-err`} aria-invalid={refusal ? true : undefined} />
        <span className="k-err" id={`${fieldId}-err`} role="alert">{refusal ?? ""}</span>
        <KActs><KButton type="submit" variant="primary" label={label} busy={busy ? busyLabel : false} /><KButton variant="ghost" label="Cancel" data-k-close="" /></KActs>
      </form>
      <p className="k-pop-foot k-note">{termsOf(kind, { ...facts, remembered: false, passwordless: false }) === "Asks for your password." && kind === "standard"
        ? "After this, standard approvals on this computer need no password for 15 minutes. You can switch to one-click approvals in Settings → People and sign-in." : termsOf(kind, facts)}</p>
    </KOverlay>}
  </>;
}

/**
 * Whether a person made this press: a click the browser raised itself (pointer, touch, keyboard, assistive
 * technology), never one a script dispatched (`button.click()`, `dispatchEvent`). Every browser says which
 * (`isTrusted`, which a script cannot set); a DOM that does not say (the unit tests') counts as a person's. This keeps a
 * script's click from standing in for a press. It proves nothing to the server, which proves the person again when the
 * act arrives.
 */
export function pressedByPerson(event: { nativeEvent: { isTrusted?: boolean } }): boolean { return event.nativeEvent.isTrusted !== false; }
