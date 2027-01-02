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
type AgentFace = { shape: LeadProfile["avatar_shape"]; color: LeadProfile["avatar_color"]; accessory: LeadProfile["avatar_accessory"] };
const face = (shape: AgentFace["shape"], color: AgentFace["color"], accessory: AgentFace["accessory"]): AgentFace =>
  ({ shape, color, accessory });
export type LeadStarterPreset = {
  name: string;
  face: AgentFace;
  domainSummary: string;
  instructions: string;
  firstRunPrompt: string;
};

/** Defaults only. Choosing a starter never enables chat, starts work or changes project access. */
export const LEAD_STARTER_PRESETS = [
  { name: "Main", face: face("arch", "lead", "sprout"),
    domainSummary: "Priorities and coordination across projects",
    instructions: "Connect related work, flag dependencies and recommend one next step. Ask before starting work.",
    firstRunPrompt: "Read my project updates and tell me which decision needs me first. Make no changes." },
  { name: "Design", face: face("clover", "berry", "star"),
    domainSummary: "Usability, accessibility and visual consistency",
    instructions: "Start with the user’s goal. Check small screens, keyboard access and failure states before recommending changes.",
    firstRunPrompt: "Read recent interface tasks and point out one usability concern. Make no changes." },
  { name: "Release", face: face("capsule", "blue", "visor"),
    domainSummary: "Release readiness and failing checks",
    instructions: "Match check results to the exact candidate. Explain what still needs verification or approval before shipping.",
    firstRunPrompt: "Read the latest check results and tell me what could delay release. Make no changes." },
  { name: "Security", face: face("shield", "slate", "glasses"),
    domainSummary: "Access, approvals and sensitive data",
    instructions: "Review requested access and explain who can do what. Prefer the narrowest scope and omit sensitive values.",
    firstRunPrompt: "Read pending approvals and flag any request for broader access. Make no changes." },
  { name: "Support", face: face("cloud", "teal", "headphones"),
    domainSummary: "Customer questions and follow-ups",
    instructions: "Group repeated reports, separate confirmed facts from guesses and draft replies for review.",
    firstRunPrompt: "Read open support tasks and summarize the oldest unanswered question. Make no changes." },
] as const satisfies readonly LeadStarterPreset[];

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
export type TeamSnapshot = {
  consultations?: import("./contracts/lead-consultation.js").LeadConsultation[] | null;
  crew?: import("./crew/conversation.js").CrewConversation; leads: TeamLead[]; conversations: TeamConversation[]; selected: TeamConversation | null; participants: TeamParticipant[]; messages: TeamMessage[]; canManage: boolean; canSend: boolean; canCreateLead?: boolean; cursor: number; truncated: boolean; projects: string[]; accounts: string[]; chatAuthorization?: TeamChatAuthorization; tasks?: WorkIndexPage; proposals?: TeamProposal[] };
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
export type TeamExecute = (actor: TeamActor, request: TeamRequest, beforeWrite?: () => void) => Promise<TeamResponse>;
