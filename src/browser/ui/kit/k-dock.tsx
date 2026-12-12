/** The phone dock for the screen’s one primary. Rules: src/design/KIT.md; same markup as src/server/kit.ts. */
import type { MouseEvent, ReactNode } from "react";
import { KButton } from "./k-button.js";

/** The phone dock: this screen's one primary (the same act its card hides on a phone). */
export const KDock = ({ children }: { children: ReactNode }) => <div className="k-dock"><div className="k-dock-primary">{children}</div></div>;

/** The phone shortcut keeps the full scope in its accessible name. */
export function KDockNeeds({ count, saturated, label, onOpen }: { count: number; saturated: boolean; label: string; onOpen: (event: MouseEvent<HTMLButtonElement>) => void }) {
  return <KButton variant="ghost" className="k-dock-needs" aria-haspopup="dialog" aria-label={`Needs you: ${label}`}
    label={`Needs you ${count}${saturated ? "+" : ""}`} onClick={onOpen} />;
}
