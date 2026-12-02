/**
 * A toast, asked for by event: the toasts' host (sonner) loads on its own after the page is drawn (lazy-views.tsx
 * Toaster), and listens for these. Its own module, importing nothing: a view's chunk can raise one without importing
 * the loader of the view chunks (browser-build.mjs refuses a chunk import cycle).
 */
export const TOAST_EVENT = "standing-orders:toast";
export type ToastAsk = { tone: "success" | "error"; words: string };
const ask = (detail: ToastAsk) => { window.dispatchEvent(new CustomEvent<ToastAsk>(TOAST_EVENT, { detail })); };
export const toast = { success: (words: string) => ask({ tone: "success", words }), error: (words: string) => ask({ tone: "error", words }) };
