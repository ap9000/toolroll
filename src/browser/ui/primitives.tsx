/**
 * Dialog adapts shadcn/ui's Radix composition (MIT).
 * See THIRD_PARTY_NOTICES.md for the pinned upstream source and modifications.
 */
import type { ComponentProps, ReactNode } from "react";
import { cn } from "./utils.js";

export type DisclosureProps = ComponentProps<"details"> & { summary: ReactNode };
export function Disclosure({ summary, className, children, ...props }: DisclosureProps) {
  return <details className={cn("ui-disclosure", className)} {...props}>
    <summary className="ui-disclosure-trigger">{summary}</summary>
    <div className="ui-disclosure-content">{children}</div>
  </details>;
}
export function Alert({ className, tone = "info", ...props }: ComponentProps<"div"> & { tone?: "info" | "error" }) {
  return <div role={tone === "error" ? "alert" : "status"} data-tone={tone} className={cn("ui-alert", `ui-alert--${tone}`, className)} {...props} />;
}

