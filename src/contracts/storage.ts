/**
 * The checkout cleanup setting (storage.ts, Settings → Storage): when a finished task's clean checkout is removed.
 * One schema for the four values `checkout_cleanup_setting.cleanup` may hold, and `CheckoutCleanup` derived from it.
 * The words a person types ("week", "off", "2 days") become a value in plain code (storage.ts `parseCleanup`) and
 * are then checked by this schema. The saved row is read by the store (item 18's to move onto `checkoutCleanupRowSchema`).
 */

import { z } from "zod";

export const checkoutCleanupSchema = z.enum(["finished", "2d", "7d", "never"]);

/** How long a task stays idle before its clean folder goes (v151, v214, checkout-cleanup.ts). A saved row's NULL is the default. */
export const checkoutIdleSchema = z.enum(["2d", "7d", "14d", "30d", "never"]);

/** Free-space floor in GB that triggers low-disk checkout cleanup (v214): 0 turns it off, NULL is the 10 GB default. */
export const checkoutLowDiskGbSchema = z.number().int().min(0).max(1000);

/** A saved `checkout_cleanup_setting` row (at most one; none means the default), unknown columns ignored. */
export const checkoutCleanupRowSchema = z.object({
  cleanup: checkoutCleanupSchema,
  idle: checkoutIdleSchema.nullable().optional(),
  low_disk_gb: checkoutLowDiskGbSchema.nullable().optional(),
});

export type CheckoutCleanup = z.infer<typeof checkoutCleanupSchema>;
export type CheckoutIdle = z.infer<typeof checkoutIdleSchema>;
