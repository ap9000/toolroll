import { createHash } from "node:crypto";

export type PlanBinding = { documentHash: string | null; termsKey: string };

export function approvalFormDigest(scopeDigest: string, documentHash: string | null, termsKey: string): string {
  return createHash("sha256")
    .update("standing-orders/browser-approval/v1\0", "utf8")
    .update(scopeDigest, "utf8")
    .update("\0", "utf8")
    .update(termsKey, "utf8")
    .update("\0", "utf8")
    .update(documentHash ?? "", "utf8")
    .digest("hex");
}
