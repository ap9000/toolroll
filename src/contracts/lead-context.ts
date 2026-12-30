/**
 * The lead's catch-up bundle (lead-context.ts): one schema for the DATA each lead turn opens with, built fresh from the
 * local database, in order of importance. The bundle is checked before it is scrubbed and serialized; its whole size
 * (TEXT_LIMITS.leadContextBytes, in UTF-8 bytes) is met in plain code after, by dropping the least important parts.
 */

import { z } from "zod";
import { limited } from "./contract.js";

/** How many tasks the bundle reads, projects it names, and open promises, corrections, proposals and memory hits it shows. */
export const LEAD_CONTEXT_COUNTS = { tasks: 8, projects: 8, moreProjects: 40, promises: 10, corrections: 5, proposals: 5, memoryHits: 5, newLessons: 3 } as const;

const LEAD_CHANNELS = ["console", "terminal", "telegram", "slack", "discord", "teams"] as const;

/** A task as the lead reads it: which project (`r1`...), its ids, state, goal, outcome, checks, the next action and
 * the questions still open on it. */
const leadTaskSchema = z.strictObject({
  repo: z.string(),
  id: z.string(),
  currentExecution: z.string(),
  fileOverlap: z.string().optional(),
  title: z.string(),
  state: z.string(),
  goal: z.string().nullable(),
  outcome: z.string().nullable(),
  checks: z.string().nullable(),
  next: z.string().nullable(),
  decisions: z.array(z.strictObject({ id: z.int(), question: z.string() })),
});

/** The lead's own open promise in this conversation, and when it is due. */
const leadPromiseSchema = z.strictObject({ id: z.int(), what: limited("promise", "leadPromise"), when: z.string(), expires: z.string() });

/** A correction the operator confirmed since the lead's last reply. */
const leadCorrectionSchema = z.strictObject({ proposal: z.int(), change: limited("correction", "leadCorrection") });

/** A lesson from reviews that began to apply since the Lead last wrote to this person (review-lessons.ts). Its rule is data. */
const leadNewLessonSchema = z.strictObject({ lesson: z.int(), repo: z.string(), rule: z.string() });

/** A proposal still open in this conversation, which a correction may affect. */
const leadOpenProposalSchema = z.strictObject({ proposal: z.int(), kind: z.string(), about: limited("about", "leadProposalAbout").nullable() });

/** Compact capabilities summary so routine proposals need no get_capabilities round-trip. */
const leadCapabilitiesSchema = z.strictObject({
  workers: z.array(z.string()),
  projects: z.array(z.strictObject({
    repo: z.string(),
    agents: z.array(z.string()),
    checks: z.string(),
    tools: z.array(z.string()).optional(),
    skills: z.array(z.string()).optional(),
  })).max(LEAD_CONTEXT_COUNTS.projects),
  integrations: z.strictObject({
    connected: z.array(z.string()),
    broken: z.array(z.string()),
  }),
});

/** Relevant project/conversation memory hits matched against the current message. */
const leadMemoryHitSchema = z.strictObject({
  kind: z.enum(["decision", "instruction", "reference", "lesson", "conversation"]),
  ref: z.string(),
  repo: z.string().nullable(),
  title: z.string(),
  snippet: z.string(),
});

const LEAD_CONTEXT_VERSION = 3;

export const leadContextSchema = z.strictObject({
  snapshotVersion: z.literal(LEAD_CONTEXT_VERSION),
  source: z.literal("local-database"),
  me: z.strictObject({ name: z.string(), persona: z.string() }),
  you: z.strictObject({ firstName: z.string().nullable(), timeZone: z.string(), today: z.string() }),
  /** Lines the person confirmed about themselves. */
  aboutYou: z.array(z.string()),
  /** The people, subagents and team chats the lead works with, one line each. */
  people: z.strictObject({ people: z.array(z.string()), subagents: z.array(z.string()), teams: z.array(z.string()) }),
  channel: z.strictObject({ id: z.enum(LEAD_CHANNELS), fit: z.string(), replyLimit: z.int().nullable() }).nullable(),
  needsYou: z.array(leadTaskSchema),
  /** This conversation's follow-through; absent outside one. */
  commitments: z.array(leadPromiseSchema).max(LEAD_CONTEXT_COUNTS.promises).optional(),
  corrections: z.array(leadCorrectionSchema).max(LEAD_CONTEXT_COUNTS.corrections).optional(),
  openProposals: z.array(leadOpenProposalSchema).max(LEAD_CONTEXT_COUNTS.proposals).optional(),
  followThrough: z.string().optional(),
  newLessons: z.array(leadNewLessonSchema).max(LEAD_CONTEXT_COUNTS.newLessons).optional(),
  tellLessons: z.string().optional(),
  projects: z.array(z.strictObject({
    repo: z.string(),
    name: z.string(),
    decisions: z.array(z.strictObject({ id: z.int(), title: z.string(), why: z.string() })),
  })).max(LEAD_CONTEXT_COUNTS.projects),
  /** The projects past those, as "id name", so one the person names is never taken for missing. */
  moreProjects: z.array(z.string()).max(LEAD_CONTEXT_COUNTS.moreProjects).optional(),
  rest: z.strictObject({
    tasks: z.array(leadTaskSchema),
    knowledge: z.array(z.strictObject({
      repo: z.string(),
      status: z.enum(["stored", "none", "unavailable"]),
      revision: z.int().nullable(),
      instructions: z.string(),
      sources: z.array(z.strictObject({ id: z.string(), title: z.string() })),
    })),
  }),
  /** Compact capabilities snapshot (workers, project agents/checks/tools/skills, connected/broken integrations). */
  capabilities: leadCapabilitiesSchema.optional(),
  /** Relevant memory hits pre-fetched for the current message; omitted when empty. */
  memoryHits: z.array(leadMemoryHitSchema).max(LEAD_CONTEXT_COUNTS.memoryHits).optional(),
  omissions: z.strictObject({
    assignments: z.int(),
    decisions: z.int(),
    projects: z.int(),
    textFields: z.int(),
    candidateScanLimited: z.boolean(),
    notes: z.array(z.string()),
    people: z.int(),
  }),
  notice: z.string(),
});

export type LeadContextBundle = z.infer<typeof leadContextSchema>;
export type LeadChannel = (typeof LEAD_CHANNELS)[number];
