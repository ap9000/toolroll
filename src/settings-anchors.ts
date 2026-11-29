/** The Settings overview's old anchors, forwarded to their group (fragments never reach the server). Its own module: the
 * page script (settings-groups-ui.ts HUB_ANCHOR_SCRIPT) and the app's version of it (browser/work/settings.ts) read
 * this one table. */
export const HUB_ANCHORS: Readonly<Record<string, string>> = {
  providers: "/settings/agents#providers", workers: "/settings/computers#workers", email: "/settings/alerts#email", "settings-chat-apps": "/settings/alerts#chat-apps",
  "telegram-token": "/settings/alerts#telegram-token", phone: "/settings/alerts#phone", notifications: "/settings/alerts#notifications",
  updates: "/settings/system#updates", accent: "/settings/general#appearance", appearance: "/settings/general#appearance",
};
