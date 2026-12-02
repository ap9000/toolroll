/** Whether Return sends a message (a desk) or writes a new line (a phone, typing): its own module, so the task page's
 * composer reads it without loading the lead chat, which is a chunk of its own (lazy-views.tsx "chat"). */
const PHONE_TYPING = "(hover: none) and (pointer: coarse) and (max-width: 900px)";
/** A phone's on-screen keyboard has no Shift + Enter, so on a phone (a touch screen of the phone layout's width, or
 * whenever mobile-viewport.ts sees its keyboard up) Return writes a new line and Send sends; Cmd/Ctrl + Enter sends
 * anywhere. A desk or a wide tablet, whose keyboards have Shift, sends on Enter. */
export function returnSends(): boolean {
  return !document.documentElement.hasAttribute("data-mobile-keyboard") && !matchMedia(PHONE_TYPING).matches;
}
