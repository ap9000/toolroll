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

/** Signed in with the identity provider: SSO step-up state (confirmed or link to confirm). */
export const StepUpContext = createContext<BrowserStepUp | undefined>(undefined);

/** Easy start: local owner without a password yet — href to `/password/set?...`. */
export const LocalStepUpContext = createContext<string | undefined>(undefined);

/** Proofs that only a password typed now satisfies: no Passwordless session and no SSO re-check. */
export const isTypedOnlyProof = (row: ProofRow): boolean =>
  row.proof === "typed-password" || row.proof === "typed-now-operator";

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
  autoFocus?: boolean;
  placeholder?: string;
  className?: string;
};

/** Whether a step-up submission is ready to post under the current session context. */
export function stepUpReady(
  proof: string,
  value: string,
  options: { passwordless?: boolean; stepUp?: BrowserStepUp; localStepUp?: string; optional?: boolean } = {},
): boolean {
  const row = proofRow(proof);
  if (row.field === null || row.proof === "none") return true;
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
  autoFocus = false,
  placeholder,
  className,
}: StepUpFieldProps) {
  const passwordless = useContext(Passwordless);
  const stepUp = useContext(StepUpContext);
  const localStepUp = useContext(LocalStepUpContext);
  const row = proofRow(proof);

  if (row.field === null || row.proof === "none") return null;
  if (row.proof === "step-up" && passwordless) return null;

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

  const typedOnly = isTypedOnlyProof(row);
  if (!typedOnly && stepUp !== undefined) {
    return (
      <>
        <input type="hidden" name={row.field} value="" />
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

  const fieldName = row.field;
  const required = !(optional && row.when !== undefined);

  return (
    <KField
      label={label}
      {...(hint === undefined ? {} : { hint })}
      {...(error === undefined ? {} : { error })}
    >
      {({ id: generatedId, describedBy, invalid }) => (
        <KInput
          id={explicitId ?? generatedId}
          type="password"
          name={fieldName}
          autoComplete="current-password"
          required={required}
          value={value}
          onChange={event => onChange(event.target.value)}
          aria-invalid={invalid || undefined}
          aria-describedby={describedBy || undefined}
          autoFocus={autoFocus || undefined}
          placeholder={placeholder}
          className={className}
          {...(typedOnly ? { "data-so-typed": true } : {})}
        />
      )}
    </KField>
  );
}

export type ReauthProofProps = {
  /** Proof kind: "step-up" (hides under Passwordless, swaps for SSO/localStepUp), "credential" (stays under Passwordless, swaps for SSO/localStepUp), or "typed-password" (only swaps for localStepUp). */
  kind?: "step-up" | "credential" | "typed-password";
  /** Form field name emitted as a hidden empty input when SSO swaps out the password input. */
  field: "token" | "password";
  children: ReactNode;
};

/** Context-aware step-up wrapper honoring `Passwordless`, `StepUpContext`, and `LocalStepUpContext` identically to `<StepUpField>`. */
export function ReauthProof({ kind = "step-up", field, children }: ReauthProofProps) {
  const passwordless = useContext(Passwordless);
  const stepUp = useContext(StepUpContext);
  const localStepUp = useContext(LocalStepUpContext);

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
