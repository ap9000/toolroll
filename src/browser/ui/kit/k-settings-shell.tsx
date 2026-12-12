/** The Settings frame. Rules: src/design/KIT.md; same markup as src/server/kit.ts. */
import { createContext, useContext, type ReactNode } from "react";
import { SETTINGS_GROUP_ICONS, SETTINGS_GROUPS } from "../../../design/kit.js";
import type { SettingsNav } from "../../../settings-shared.js";
import { KIcon } from "./k-icon.js";
import { KPhoneHeader } from "./k-page-header.js";
import { RowStatusGlyph } from "./k-row.js";

export const SettingsNavContext = createContext<SettingsNav>("basic");

export function useSettingsGroups() {
  const nav = useContext(SettingsNavContext);
  return SETTINGS_GROUPS.filter(([, slug]) => slug === "spend" ? nav === "all" : slug !== "system" || nav !== "basic");
}

/** Use the full index for a direct link's breadcrumb, the visible groups for both menus. */
export function KSettingsShell({ group, title, lead, sub, back, flags = {}, children }: { group: string; title: string; lead?: string; sub?: boolean; back?: string; flags?: Readonly<Record<string, boolean>>; children: ReactNode }) {
  const groups = useSettingsGroups();
  const own = SETTINGS_GROUPS.find(([, slug]) => slug === group);
  const hub = group === "hub" || own === undefined;
  const backTo = back ?? (hub ? undefined : sub ? own[2] : "/settings");
  return <>
    <KPhoneHeader title={hub ? "Settings" : title} {...(backTo ? { back: backTo } : {})} />
    <div className="k-tb"><h1>Settings</h1>{!hub && <nav className="k-tb-ctx k-crumbs" aria-label="Breadcrumb">{sub && <><a href={own[2]}>{own[0]}</a><span className="k-sep" aria-hidden="true">/</span></>}<b aria-current="page">{title}</b></nav>}</div>
    <div className="k-settings">
      <nav className="k-snav" aria-label="Settings">
        <a className="k-nav k-nav-top" href="/settings" aria-current={hub ? "page" : undefined}><KIcon name="home" /><span className="k-nav-l">Overview</span></a>
        {groups.map(([label, slug, href]) => (
          <a key={slug} className="k-nav" href={href} aria-current={slug === group ? "page" : undefined}>
            {flags[slug] ? <RowStatusGlyph tone="needs" /> : <KIcon name={SETTINGS_GROUP_ICONS[slug]!} />}
            <span className="k-nav-l">{label}{flags[slug] && <span className="k-sr"> (needs you)</span>}</span>
          </a>
        ))}
      </nav>
      <div className="k-sbody"><header><h2 className="k-same">{title}</h2>{lead && <p>{lead}</p>}</header>{children}</div>
    </div>
  </>;
}
