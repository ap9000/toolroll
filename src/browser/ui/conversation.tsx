/**
 * Adapted from AI Elements Conversation and Message, Copyright 2023 Vercel, Inc.
 * Apache-2.0; source and changes recorded in THIRD_PARTY_NOTICES.md.
 */
import type { ComponentProps } from "react";
import { cn } from "./utils.js";

export function Message({ className, from, ...props }: ComponentProps<"article"> & { from: "user" | "assistant" | "system" }) {
  return <article className={cn("ui-message", `ui-message--${from}`, className)} data-from={from} {...props} />;
}
export function MessageContent({ className, ...props }: ComponentProps<"div">) {
  return <div className={cn("ui-message-content", className)} {...props} />;
}
