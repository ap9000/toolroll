import { lazy, Suspense, useEffect, useState, type ComponentProps } from "react";
import type { Gallery } from "../../appearance.js";
import { KLinkButton, SettingsNavContext } from "../ui/kit/index.js";
import { SettingsAreaPageView } from "./settings-area-view.js";

// A fragment never reaches the server. Older bookmarks and the section jump can
// still open the picker in place without a second document or an eager preload.
const Picker = lazy(() => import("./appearance-view.js").then(m => ({ default: m.AppearancePicker })));

function DeferredPicker({ gallery }: { gallery: Gallery }) {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    const reveal = () => { if (location.hash === "#appearance") setOpen(true); };
    reveal();
    window.addEventListener("hashchange", reveal);
    return () => window.removeEventListener("hashchange", reveal);
  }, []);
  return open
    ? <Suspense fallback={<p role="status">Loading appearance…</p>}><Picker gallery={gallery} /></Suspense>
    : <KLinkButton href="?section=appearance" label="Choose theme and colors" />;
}

export function GeneralView({ view }: Pick<ComponentProps<typeof SettingsAreaPageView>, "view">) {
  return <SettingsNavContext.Provider value={view.nav ?? "basic"}>
    <SettingsAreaPageView view={view} Picker={DeferredPicker} />
  </SettingsNavContext.Provider>;
}
