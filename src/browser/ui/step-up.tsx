/**
 * Browser step-up field & contexts for migrated React views: renders the exact
 * proof UI required by `PROOF_INVENTORY` (`settings-proofs.ts`), honoring
 * `Passwordless`, `StepUpContext` (SSO), and `LocalStepUpContext` (local owner
 * without a password yet), identically to `settings-kit.ts` + `ssoStepUps` +
 * `localOwnerStepUps`.
 */
import { createContext, useContext, type ReactNode } from "react";
import type { BrowserStepUp } from "../../browser-workspace.js";
import { proofRow, type ProofRow } from "../../settings-proofs.js";
import { KField, KInput } from "./kit/k-field.js";

/** Passwordless is on for this signed-in browser (docs/plans/passwordless.md), set once where the workspace mounts. */
export const Passwordless = createContext(false);

/** Fast-mode acts currently authorized for this browser session + transport (`fastOwnerMay`). */
export const FastOwnerActsContext = createContext<ReadonlySet<string>>(new Set());

/** Signed in with the identity provider: SSO step-up state (confirmed or link to confirm). */
export const StepUpContext = createContext<BrowserStepUp | undefined>(undefined);

/** Easy start: local owner without a password yet — href to `/password/set?...`. */
export const LocalStepUpContext = createContext<string | undefined>(undefined);

/** Proofs that only a password typed now satisfies: no Passwordless session and no SSO re-check. */
export const isTypedOnlyProof = (row: ProofRow): boolean => row.proof === "typed-password" || row.proof === "typed-now-operator";

/** Whether `row` is covered by an authorized Fast-mode act in `fastActs`. */
export function fastActCovers(row: ProofRow, fastActs?: ReadonlySet<string> | readonly string[]): boolean {
  if (row.fastAct === undefined || fastActs === undefined) return false;
  return Array.isArray(fastActs) ? fastActs.includes(row.fastAct) : (fastActs as ReadonlySet<string>).has(row.fastAct);
}

export type StepUpFieldProps = {
  /** Proof inventory row id (`settings-proofs.ts`). */
  proof: string;
  value: string;
  onChange: (value: string) => void;
  id?: string;
  label?: string;
  hint?: string;
  error?: string | null;
  optional?: boolean;
  /** The form asks for this in its own popover now that the app runs (settings-form.tsx): the field in the form is
   * hidden, so it is never required there (a hidden required field blocks the post before Save is even pressed). */
  askedElsewhere?: boolean;
  autoFocus?: boolean;
  placeholder?: string;
  className?: string;
};

/** Whether a step-up submission is ready to post under the current session context. */
export function stepUpReady(
  proof: string,
  value: string,
  options: { passwordless?: boolean; fastActs?: ReadonlySet<string> | readonly string[]; stepUp?: BrowserStepUp; localStepUp?: string; optional?: boolean } = {},
): boolean {
  const row = proofRow(proof);
  if (row.field === null || row.proof === "none") return true;
  if (fastActCovers(row, options.fastActs)) return true;
  if (row.proof === "step-up" && options.passwordless === true) return true;
  if (options.localStepUp !== undefined) return false;
  if (!isTypedOnlyProof(row) && options.stepUp !== undefined) return options.stepUp.fresh;
  if (options.optional === true && row.when !== undefined) return true;
  return value !== "";
}

/** React equivalent of `proofField` (`settings-kit.ts`) + `ssoStepUps` + `localOwnerStepUps`. */
export function StepUpField({
  proof,
  value,
  onChange,
  id: explicitId,
  label = "Your Toolroll password",
  hint,
  error,
  optional = false,
  askedElsewhere = false,
  autoFocus = false,
  placeholder,
  className,
}: StepUpFieldProps) {
  const fastActs = useContext(FastOwnerActsContext);
  const row = proofRow(proof);
  if (row.field === null || row.proof === "none") return null;
  if (fastActCovers(row, fastActs)) return null;
  const typedOnly = isTypedOnlyProof(row);
  const fieldName = row.field;
  const required = !askedElsewhere && !(optional && row.when !== undefined);

  return (
    <ReauthProof kind={typedOnly ? "typed-password" : row.proof === "step-up" ? "step-up" : "credential"} field={fieldName} {...(row.fastAct === undefined ? {} : { fastAct: row.fastAct })}>
      <KField label={label} {...(hint === undefined ? {} : { hint })} {...(error === undefined ? {} : { error })}>
        {({ id: generatedId, describedBy, invalid }) => (
          <KInput
            id={explicitId ?? generatedId}
            type="password"
            name={fieldName}
            autoComplete="current-password"
            required={required}
            value={value}
            onChange={(event) => onChange(event.target.value)}
            aria-invalid={invalid || undefined}
            aria-describedby={describedBy || undefined}
            autoFocus={autoFocus || undefined}
            placeholder={placeholder}
            className={className}
            {...(typedOnly ? { "data-so-typed": true } : {})}
          />
        )}
      </KField>
    </ReauthProof>
  );
}

export type ReauthProofProps = {
  /** Proof kind: "step-up" (hides under Passwordless, swaps for SSO/localStepUp), "credential" (stays under Passwordless, swaps for SSO/localStepUp), or "typed-password" (only swaps for localStepUp). */
  kind?: "step-up" | "credential" | "typed-password";
  /** Form field name emitted as a hidden empty input when SSO swaps out the password input. */
  field: string;
  /** Optional Fast-mode act: when present in `FastOwnerActsContext`, hides the password input entirely. */
  fastAct?: string;
  children: ReactNode;
};

/** Context-aware step-up wrapper honoring `FastOwnerActsContext`, `Passwordless`, `StepUpContext`, and `LocalStepUpContext` identically to `<StepUpField>`. */
export function ReauthProof({ kind = "step-up", field, fastAct, children }: ReauthProofProps) {
  const passwordless = useContext(Passwordless);
  const fastActs = useContext(FastOwnerActsContext);
  const stepUp = useContext(StepUpContext);
  const localStepUp = useContext(LocalStepUpContext);

  if (fastAct !== undefined && fastActs.has(fastAct)) return null;
  if (kind === "step-up" && passwordless) return null;

  if (localStepUp !== undefined) {
    return (
      <p className="k-note" data-local-step-up>
        Set a password to do this.{" "}
        <a className="k-link" href={localStepUp}>
          Set a password
        </a>
      </p>
    );
  }

  if (kind !== "typed-password" && stepUp !== undefined) {
    return (
      <>
        <input type="hidden" name={field} value="" />
        {stepUp.fresh ? (
          <span className="sso-step-up" data-sso-step-up="confirmed">
            Confirmed with {stepUp.label}
          </span>
        ) : (
          <a className="sso-step-up" data-sso-step-up="confirm" href={stepUp.confirmHref}>
            Confirm with {stepUp.label}
          </a>
        )}
      </>
    );
  }

  return <>{children}</>;
}
