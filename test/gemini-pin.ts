import { openStore, type Store } from "../src/store.js";

// The legacy CLI remains available by explicit task override. Saved defaults
// now select agy, so they cannot exercise Gemini's native attestation protocol.
export function pinGemini(target: Store | string, task: string, model = "gemini-2.5-pro") {
  const store = typeof target === "string" ? openStore(target) : target;
  try {
    const result = store.editTaskRoute(store.lookupRef(task)!.id, {
      by: "fixture", authenticate: () => ({ ok: true }),
      override: { phase: "build", provider: "gemini", model },
    }, new Date());
    if (!result.ok) throw Error(result.detail);
  } finally {
    if (typeof target === "string") store.close();
  }
}
