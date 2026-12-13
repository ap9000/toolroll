import type { appearanceOf } from "../../browser-lazy-parts.js";
import { KPageHeader, SettingsNavContext } from "../ui/kit/index.js";
import { AppearancePicker } from "./appearance-picker.js";
import { SettingsAreaPageView } from "./settings-area-view.js";

export { AppearancePicker };

export function AppearanceView({ area, firstRun }: NonNullable<ReturnType<typeof appearanceOf>>) {
  if (firstRun) return <div data-kit-page=""><KPageHeader title="Customize the look" />
    <div className="k-doc"><AppearancePicker gallery={firstRun} firstRun /></div></div>;
  return <SettingsNavContext.Provider value={area.nav ?? "basic"}>
    <SettingsAreaPageView view={area} Picker={AppearancePicker} />
  </SettingsNavContext.Provider>;
}
