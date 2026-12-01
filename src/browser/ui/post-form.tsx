import { createContext, forwardRef, useContext, type FormHTMLAttributes, type ReactNode } from "react";
import { ReauthProof } from "./step-up.js";

/** The signed-in session's form token, set once where the workspace mounts. */
export const FormToken = createContext("");

/** A ceremony's re-authentication field: shown, or with Passwordless on, left out (the form posts no password),
 * and honors `StepUpContext` (SSO) and `LocalStepUpContext` via `ReauthProof`. Never for a secret or a key. */
export function Reauth({
  children,
  kind = "step-up",
  field = "token",
}: {
  children: ReactNode;
  kind?: "step-up" | "credential" | "typed-password";
  field?: "token" | "password";
}) {
  return <ReauthProof kind={kind} field={field}>{children}</ReauthProof>;
}

/** A POST form: the only way the workspace writes one. It carries the session's form token itself. */
export const PostForm = forwardRef<HTMLFormElement, Omit<FormHTMLAttributes<HTMLFormElement>, "method">>(function PostForm({ children, ...props }, ref) {
  const csrf = useContext(FormToken);
  return <form ref={ref} method="post" {...props}><input type="hidden" name="csrf" value={csrf} />{children}</form>;
});

export { LocalStepUpContext, Passwordless, ReauthProof, StepUpContext, StepUpField, isTypedOnlyProof, stepUpReady, type ReauthProofProps, type StepUpFieldProps } from "./step-up.js";
