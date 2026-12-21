/**
 * Typing into a deferred part's copy before the page's code had arrived (lazy-views.tsx DeferredPart): read from the
 * copy, then put into the real part's same fields once it replaces it. Carried in the part's own chunk, so the
 * workspace bundle doesn't. */
type Typed = { values: { at: number; value: string }[]; focused: number | null };
const FIELDS = "textarea, input:not([type=hidden]):not([type=checkbox]):not([type=radio]):not([type=submit]):not([type=button])";
/** What a person typed into the copy's fields (by their order in it), and which one held the focus. */
export function typedInto(box: HTMLElement | null): Typed | null {
  if (box === null) return null;
  const fields = [...box.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>(FIELDS)];
  const values = fields.flatMap((field, at) => field.value !== field.defaultValue ? [{ at, value: field.value }] : []);
  const focused = fields.findIndex(field => field === document.activeElement);
  return values.length === 0 && focused < 0 ? null : { values, focused: focused < 0 ? null : focused };
}
/** Put it into the real part's same fields as if typed there, so its own state (a draft) has it. */
export function carryTyped(box: HTMLElement, typed: Typed): void {
  const fields = [...box.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>(FIELDS)];
  for (const { at, value } of typed.values) {
    const field = fields[at];
    if (field === undefined || field.value !== field.defaultValue) continue;
    // Through the element's own value setter, which React's change tracking reads, not the instance's.
    Reflect.set(Object.getPrototypeOf(field) as object, "value", value, field);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  }
  if (typed.focused !== null) fields[typed.focused]?.focus();
}
