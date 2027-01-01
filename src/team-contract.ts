import type { WorkIndexPage } from './work-index.js';
import type { BrowserActionCard } from './browser-workspace.js';
import type { Principal } from './operate-remote.js';
/** Shared central-team transport contract. Requests never establish actor identity. */
export type TeamActor = { name: string; generation: number; via?: "cookie" | "bearer";
  /** Set when an `so_` API token signed in: its scope and project limit narrow every check, never widen one. */
  principal?: Principal };
export type TeamRole = 'viewer' | 'contributor' | 'manager';
export const avatarShapes = ["arch", "shield", "clover", "capsule", "cloud", "hex", "starburst", "sparkle"] as const;
export const avatarColors = ["lead", "codex", "claude", "gemini", "blue", "berry", "slate", "teal"] as const;
export const avatarAccessories = ["none", "visor", "star", "headphones", "glasses", "sprout", "wrench"] as const;
export type LeadProfile = {
  avatar_shape: typeof avatarShapes[number];
  avatar_color: typeof avatarColors[number];
  avatar_accessory: typeof avatarAccessories[number];
  domain_summary: string;
};
export type LeadPin = Partial<LeadProfile> & {
  leadId: string; name: string; status?: "active" | "paused"; thread?: number;
  scope?: { kind: "project" | "task"; key: string };
};
export type TeamLead = Partial<LeadProfile> & { id: string; name: string; instructions: string; projects: string[]; revision: number; status: 'active' | 'paused'; createdBy: string };
export type TeamConversation = { id: string; leadId: string; title: string; visibility: 'private' | 'team'; projects: string[]; revision: number; threadId: number; createdBy: string; follow: boolean };
type TeamParticipant = { account: string; role: TeamRole; active: boolean };
export type TeamMessage = { setup?: import("./contracts/task-setup.js").TaskSetup; id: number; author: string; role: 'operator' | 'assistant'; text: string; status: 'queued' | 'running' | 'answered' | 'failed' | 'cancelled' | 'uncertain'; revision: number; createdAt: string; requestId: string | null; turnId: number | null; error: string | null };
export type TeamChatAuthorization = { enabled: boolean; provider: string | null; model: string | null; dailyTurns: number; weeklyCeilingUsd: number | null; conversationCeilingUsd: number | null; termsDigest: string; waitingReason?: string };
/** Browser cards extend the existing CLI summary; both refer to the same saved proposal. */
export type TeamProposal = { id: number; turnId: number; title: string; state: string; href: string; card?: BrowserActionCard };
export type TeamSnapshot = { crew?: import("./crew/conversation.js").CrewConversation; leads: TeamLead[]; conversations: TeamConversation[]; selected: TeamConversation | null; participants: TeamParticipant[]; messages: TeamMessage[]; canManage: boolean; canSend: boolean; canCreateLead?: boolean; cursor: number; truncated: boolean; projects: string[]; accounts: string[]; chatAuthorization?: TeamChatAuthorization; tasks?: WorkIndexPage; proposals?: TeamProposal[] };
export const TEAM_OPERATIONS = ['pins', 'pin', 'reorder-pins', 'crew', 'list', 'show', 'create-lead', 'update-lead', 'create-conversation', 'member', 'send', 'edit', 'withdraw', 'read', 'authorize', 'follow', 'stop', 'transfer'] as const;
export type TeamOperation = typeof TEAM_OPERATIONS[number];
/** Whether each operation writes anything (a read receipt included). Exhaustive, so a new operation can't default to read. */
export const TEAM_MUTATIONS: Readonly<Record<TeamOperation, boolean>> = {
  pins: false, pin: true, 'reorder-pins': true, crew: false, list: false, show: false, 'create-lead': true, 'update-lead': true, 'create-conversation': true, member: true, send: true, edit: true,
  withdraw: true, read: true, authorize: true, follow: true, stop: true, transfer: true,
};
/** Whether this actor may run `operation`: a read-scope token never writes. */
export const teamScopeAllows = (actor: TeamActor, operation: TeamOperation): boolean =>
  !TEAM_MUTATIONS[operation] || actor.principal === undefined || actor.principal.scope === 'act';
export type TeamRequest = { operation: TeamOperation; args: Record<string, unknown> };
export type TeamResponse = { version: 1; ok: boolean; code: string; message: string; result?: unknown; snapshot?: TeamSnapshot };
export type TeamExecute = (actor: TeamActor, request: TeamRequest) => Promise<TeamResponse>;
