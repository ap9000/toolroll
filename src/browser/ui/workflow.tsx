/**
 * Adapted from AI Elements Artifact.
 * Copyright 2023 Vercel, Inc. Apache-2.0; see THIRD_PARTY_NOTICES.md.
 * Presentation only: saved server state owns approval and completion.
 */
import type { ComponentProps } from "react";
import { cn } from "./utils.js";

export function Artifact({ className, ...props }: ComponentProps<"section">) {
  return <section className={cn("ui-artifact", className)} {...props} />;
}
export function ArtifactContent({ className, ...props }: ComponentProps<"div">) {
  return <div className={cn("ui-artifact-content", className)} {...props} />;
}
