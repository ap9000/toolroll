/**
 * The one set of chat tables every chat app shares (v116): Telegram, Slack, Discord and Teams keep their pairings,
 * received events, planned message parts, buttons, rooms and delivery receipts here, each row keyed by `provider`.
 * A row's identity is (provider, id): ids carried over from the per-app tables keep their numbers, and nothing infers
 * the app from an id. A leaf: it imports nothing. The tables themselves are created by the store baseline (store-baseline.ts).
 */

export const CHAT_PROVIDERS = ["telegram", "slack", "discord", "teams"] as const;
export type ChatProvider = (typeof CHAT_PROVIDERS)[number];
export const isChatProvider = (value: unknown): value is ChatProvider => CHAT_PROVIDERS.includes(value as ChatProvider);

/** Every shared chat table, parents before children. */
export const CHAT_TABLES = [
  "chat_binding",
  "chat_pair",
  "chat_event",
  "chat_part",
  "chat_action",
  "chat_progress",
  "chat_runtime",
  "chat_room",
  "chat_meta",
  "chat_flow_action",
  "chat_flow_prompt",
  "chat_flow_choice",
  "chat_flow_note",
  "chat_question_action",
  "chat_question_prompt",
  "chat_ask_action",
  "chat_message_ref",
  "chat_note_draft",
  "chat_digest",
] as const;
