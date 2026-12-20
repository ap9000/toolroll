/**
 * Additive session-view contracts (one session, two views: chat and terminal).
 * Kept as additive optional fields so older apps keep working and the local engine contract digest
 * stays unchanged until client models are regenerated together.
 */
import { z } from "zod";

const hex32 = z.string().regex(/^[0-9a-f]{32}$/);

export const SESSION_VIEW_KINDS = ["chat", "terminal"] as const;
export const sessionViewKindSchema = z.enum(SESSION_VIEW_KINDS);
export type SessionViewKind = z.infer<typeof sessionViewKindSchema>;

export const SESSION_VIEW_DRIVERS = ["chat", "terminal"] as const;
export const sessionViewDriverSchema = z.enum(SESSION_VIEW_DRIVERS);
export type SessionViewDriver = z.infer<typeof sessionViewDriverSchema>;

export const SESSION_VIEW_PROMPT_KINDS = ["permission", "question", "trust", "menu"] as const;
export const sessionViewPendingPromptSchema = z.object({
  kind: z.enum(SESSION_VIEW_PROMPT_KINDS),
  /** Where the person can answer this prompt: "terminal" only (never typed by Toolroll), or "either" over a structured channel. */
  answerIn: z.enum(["terminal", "either"]),
  /** Plain-English instruction for Chat (e.g. "Answer this in the terminal"). */
  message: z.string(),
  toolUseId: z.string().optional(),
});
export type SessionViewPendingPrompt = z.infer<typeof sessionViewPendingPromptSchema>;

/**
 * Per-chat view state exposed to Mac, iPhone, web and TUI:
 * - `views`: which views this chat offers ("chat", and "terminal" when supported)
 * - `driver`: who currently drives the session ("chat" or "terminal")
 * - `open`: whether the live terminal for this session is currently open
 * - `terminalId`: 32-hex terminal id to attach to at GET /term/<id>/socket when open, else null
 * - `terminalUnavailableReason`: plain-English reason when terminal view is not offered, else null
 * - `switchingToTerminal` / `switchingReason`: set while waiting for a running `claude -p` turn to finish
 * - `pendingPrompt`: set when the terminal awaits a permission/trust/menu/question answer
 */
export const sessionViewSchema = z.object({
  views: z.array(sessionViewKindSchema),
  driver: sessionViewDriverSchema,
  open: z.boolean(),
  terminalId: hex32.nullable(),
  terminalUnavailableReason: z.string().nullable(),
  switchingToTerminal: z.boolean().optional(),
  switchingReason: z.string().nullable().optional(),
  pendingPrompt: sessionViewPendingPromptSchema.nullable().optional(),
});
export type SessionViewState = z.infer<typeof sessionViewSchema>;

/** Additive optional fields on GET /term/state (including ?thread=<32-hex>) and its sessions[]. */
export const termStateSessionViewExtensionSchema = z.object({
  sessionView: sessionViewSchema.optional(),
});
export const termSessionThreadExtensionSchema = z.object({
  threadId: hex32.nullable().optional(),
});

/** Additive optional field on GET /engine/direct-chats/<id> and list summaries. */
export const directChatSessionViewExtensionSchema = z.object({
  sessionView: sessionViewSchema.optional(),
});

/** Additive optional fields on POST /term/start responses when opening a Direct Chat terminal. */
export const termStartedSessionViewExtensionSchema = z.object({
  threadId: hex32.optional(),
  waiting: z.boolean().optional(),
  sessionView: sessionViewSchema.optional(),
});
