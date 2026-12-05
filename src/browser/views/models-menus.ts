/**
 * Settings → Models' role menus, read when they are needed. The page draws each role's menu with its current choice only
 * (ModelsView.menusLater: the page goes out uncompressed and every option is drawn twice, for the app and for no script);
 * the full menus come from GET /settings/models/menus when the menus are opened, the filter is used, or More / Fewer
 * agents is pressed. Switching agents swaps the menus in place: the page's unsaved choices are never touched here.
 */
import { useRef, useState } from "react";
import type { ModelsMenus, ModelsView } from "../../settings-data.js";

export type RoleGroups = ModelsView["roles"][number]["groups"];
export type MenusMode = "all" | "short";

/** A role's full menu from the menus read (none for a role it doesn't name). */
export function menuGroups(menus: ModelsMenus, key: string): RoleGroups {
  return (menus.roles[key] ?? []).flatMap((provider) => {
    const one = menus.providers[provider];
    return one === undefined ? [] : [{ label: one.label, provider, options: one.options }];
  });
}

export const CUSTOM_SENTINEL = "__custom__";

/** What a choice its menu no longer lists is called (an agent the shorter menus leave out), from the menus known. */
export function choiceLabel(value: string, known: readonly RoleGroups[number][]): string {
  const at = value.indexOf("|");
  const provider = value.slice(0, at), model = value.slice(at + 1);
  const group = known.find((one) => one.provider === provider);
  const name = group?.label ?? provider;
  if (model === CUSTOM_SENTINEL) return `${name} · Other model…`;
  return `${name} · ${group?.options.find((one) => one.value === model)?.label ?? model}`;
}

export function useModelMenus(view: ModelsView, manage: boolean) {
  const agents = view.agents ?? { all: true, hidden: 0 };
  const initialMode: MenusMode = agents.all ? "all" : "short";
  const [showAll, setShowAll] = useState(agents.all);
  const [menus, setMenus] = useState<Partial<Record<MenusMode, ModelsMenus>>>({});
  const [wait, setWait] = useState<"idle" | "loading" | "failed">("idle");
  const asked = useRef(new Set<MenusMode>());
  const mode: MenusMode = showAll ? "all" : "short";
  // The menus the page drew are already full (?agents=all or ?menus=1 without the script).
  const drawnFull = (m: MenusMode) => view.menusLater !== true && m === initialMode;
  const load = (m: MenusMode = mode) => {
    if (!manage || drawnFull(m) || menus[m] !== undefined || asked.current.has(m)) return;
    asked.current.add(m);
    setWait("loading");
    void fetch(`/settings/models/menus?scope=${encodeURIComponent(view.scope.value)}&agents=${m}`, { credentials: "same-origin", headers: { accept: "application/json" } })
      .then(async (response) => {
        if (!response.ok) throw new Error(String(response.status));
        const read = (await response.json()) as ModelsMenus;
        setMenus((prev) => ({ ...prev, [m]: read }));
        setWait("idle");
      })
      .catch(() => {
        asked.current.delete(m);
        setWait("failed");
      });
  };
  const groupsFor = (role: ModelsView["roles"][number]): RoleGroups => {
    const read = menus[mode];
    if (read !== undefined) return menuGroups(read, role.key);
    if (drawnFull(mode)) return role.groups;
    // The other list stands in while this one loads.
    const other = menus[mode === "all" ? "short" : "all"];
    return other !== undefined ? menuGroups(other, role.key) : role.groups;
  };
  /** Every agent's menu known so far, for naming a choice its role's menu no longer lists. */
  const known = (): RoleGroups => [
    ...[menus.all, menus.short].flatMap((one) => (one === undefined ? [] : Object.entries(one.providers).map(([provider, g]) => ({ provider, label: g.label, options: g.options })))),
    ...view.roles.flatMap((role) => role.groups),
  ];
  const toggle = () => {
    const next = !showAll;
    setShowAll(next);
    load(next ? "all" : "short");
  };
  return { showAll, wait, load, groupsFor, known, toggle };
}
