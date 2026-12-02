/**
 * The settings script inventory (settings plan v2 §2.4): every page script a Settings page carries today, listed apart
 * from proofs (settings-proofs.ts). A merged area page carries none (`functional` empty); each script moves, with the
 * act that needs it, to that act's change document, so the page it rides is always its own document and never changes
 * in place. Data only: settings-scripts.test.ts pins each row to the handler that sends the script today.
 */

export type ScriptRow = {
  /** Stable id. */
  readonly id: string;
  /** What the script does, in words. */
  readonly does: string;
  /** The exported name the page's handler sends (the module it comes from, relative to src/). */
  readonly symbol: string;
  readonly module: string;
  /** The route row whose page sends it today (at 271c93e1). */
  readonly today: string;
  /** The section whose change document will carry it (settings-section-table.ts), and the slice that moves it. */
  readonly section: string;
  readonly slice: string;
  /** It fetches from the page (the CSP's connect-src opens for it). */
  readonly fetches: boolean;
  /** Anything else the move must keep, in words. */
  readonly keep?: string;
};

export const SCRIPT_INVENTORY: readonly ScriptRow[] = Object.freeze([
  { id: "openrouter-picker", does: "Searches OpenRouter's model catalog in project setup", symbol: "openRouterPickerScript", module: "openrouter-models.ts", today: "control", section: "builder", slice: "P5", fetches: false },
  { id: "phone-pairing", does: "Follows a phone pairing in progress: swaps the QR for the code to compare, counts down, and reloads on the outcome; then waits for the iPhone's passkey", symbol: "PHONE_PAIRING_SCRIPT", module: "server/settings-phone.ts", today: "settings.phone", section: "phone-pair", slice: "companion-perfect", fetches: true,
    keep: "the pair POST's sensitive answer carries it too; without JavaScript the page works by reload" },
] satisfies ScriptRow[]);
