/** The person's own Telegram pairing, from the console, built on the shared chat settings page. */
import type { Store } from "./store.js";
import { html, joinHtml, type Html } from "./html.js";
import { chatSettingsHtml, postForm, settingsRecord } from "./chat-settings-page.js";
import { acts, btn, note, settingsSection } from "./server/kit.js";

/** How long a written reply may wait to be sent before it shows here with a Retry. */
export const UNSENT_REPLY_MS = 2 * 60_000;

export function telegramSettingsHtml(
  store: Store,
  botId: string | null,
  who: string,
  options: { code?: string; problem?: string; now?: Date } = {},
): Html {
  const unsent = botId === null ? [] : store.unsentTelegramReplies(botId, who, new Date((options.now ?? new Date()).getTime() - UNSENT_REPLY_MS));
  const oldest = unsent[0];
  return chatSettingsHtml(store, "", { ...options, who }, {
    provider: "telegram",
    label: "Telegram",
    credentials: botId === null ? null : { installation: botId, app: botId, bot: botId, workspace: "Telegram" },
    steps: html``,
    pairWhere: "to the bot in a private Telegram chat",
    tryLine: html`In your private chat with the bot, send <code class="k-mono">/status</code>. It answers without an AI model.`,
    pairCommand: "/pair",
    pairSectionTitle: "2. Pair your phone",
    extra: note(html`Each teammate pairs their own private chat. To connect a group, a conversation manager sends <code class="k-mono">/team</code> there and chooses a conversation. Everyone in the group can read its replies.`),
    externalSetup: {
      unconfigured: joinHtml([
        settingsSection({ id: "telegram-bot", title: "1. Bot token", state: " · Not saved",
          lead: "No Telegram bot is connected yet. An approver saves the bot token first.",
          body: acts(btn("Open Chat apps and alerts", { sm: true, href: "/settings/alerts#telegram-token" })) }),
        settingsSection({ id: "telegram-pair", title: "2. Pair your phone", body: note("Once the bot token is saved, pair your phone here.") }),
      ]),
      configured: settingsSection({ id: "telegram-bot", title: "1. Bot token", state: " · Saved",
        body: note(html`Saved on <a class="k-link" href="/settings/alerts#telegram-token">Chat apps and alerts</a>.`) }),
    },
    pairCopy: {
      paired: "Your phone is paired.",
      unpaired: "Your phone is not paired.",
      pairButton: "Pair my phone",
      pairConfirm: "Pair your phone with Telegram",
      pairBody: "You get a one-time code to send to the bot.",
      unpairButton: "Unpair my phone",
      unpairConfirm: "Unpair your phone from Telegram",
      unpairBody: "This phone will lose access. Its existing Telegram buttons will stop working.",
      pairProof: "telegram-pair",
      unpairProof: "telegram-unpair",
      codeLead: "Send this to the bot in a private Telegram chat within 10 minutes:",
      codeNote: "The code works once. That chat then answers as you, so treat it like your sign-in.",
      checkSection: (paired) => options.code !== undefined
        ? settingsSection({ id: "telegram-check", title: "3. Check it works",
            lead: "Once you've sent it, this page says your phone is paired.",
            body: acts(btn("Check connection", { sm: true, href: "/settings/telegram" })) })
        : settingsSection({ id: "telegram-check", title: "3. Check it works",
            lead: paired ? html`In your private chat with the bot, send <code class="k-mono">/status</code>. It answers without an AI model.` : "Pair your phone first.",
            body: oldest === undefined ? "" : settingsRecord({
              title: unsent.length === 1 ? html`A reply hasn't reached your phone` : html`${unsent.length} replies haven't reached your phone`,
              sub: `Trying since ${oldest.since.slice(11, 16)} UTC${oldest.error === null ? "" : `: ${oldest.error}`}`,
              action: postForm("/settings/telegram/retry", btn("Retry", { sm: true, type: "submit" })),
              attrs: { role: "status", "data-unsent-replies": true },
            }) }),
    },
  });
}