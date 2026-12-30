/**
 * The crew board's shared contract. A crew is the tasks a Lead started for one job; a lane is a task (`task.id`).
 * One Lead thread can have several crews, one after another or at once; an unrelated task is in none of them.
 * The board stores and serves posts (src/crew/), workflows post to it and read from it through CrewPort.
 * Post text is context for people and agents. It never grants, approves or changes anything.
 */
import { z } from "zod";

export const CREW_KINDS = ["intent", "claim", "finding", "failure", "decision", "status", "question", "control"] as const;
export type CrewKind = (typeof CREW_KINDS)[number];
export const CREW_LIMITS = Object.freeze({
  body: 2_000, files: 20, path: 400, page: 50,
  wakePosts: 20, wakeChars: 6_000, postsPerMinute: 6,
});

export const CrewKindSchema = z.enum(CREW_KINDS);
/** Repo-relative: no absolute path, no `..`, no empty part. A trailing slash claims the folder. */
export const CrewPathSchema = z.string().min(1).max(CREW_LIMITS.path)
  .refine(path => !/^([/~\\]|[A-Za-z]:)/.test(path) && !path.includes("\\") && !path.includes("\0")
    && path.replace(/\/$/, "").split("/").every(part => part !== "" && part !== "." && part !== ".."), "Use a path inside the project.");
export const CrewPostInputSchema = z.strictObject({
  kind: CrewKindSchema,
  body: z.string().trim().min(1).max(CREW_LIMITS.body),
  files: z.array(CrewPathSchema).max(CREW_LIMITS.files).default([]),
  /** The post this answers; replies to a reply join its root. */
  replyTo: z.number().int().positive().nullable().default(null),
  /** A lane's task id for a direct message; null is everyone in the crew. */
  toLane: z.string().min(1).max(200).nullable().default(null),
});
export type CrewPostInput = z.infer<typeof CrewPostInputSchema>;

/** Decided by the server from who is calling, never read from a request. */
export type CrewAuthor =
  | { kind: "person"; name: string }
  | { kind: "lead" }
  | { kind: "lane"; lane: string }
  | { kind: "workflow"; card: number; step: string };

export type CrewOverlap = { lane: string; path: string; post: number };
export type CrewPost = {
  id: number; board: number; seq: number; author: CrewAuthor; kind: CrewKind;
  threadRoot: number | null; toLane: string | null; body: string; files: readonly string[];
  overlaps: readonly CrewOverlap[]; at: string;
};
export type CrewRefusal = "no-board" | "off" | "not-member" | "rate-limited" | "invalid" | "secret" | "unknown-post";
export type CrewPosted = { ok: true; post: CrewPost } | { ok: false; reason: CrewRefusal; message: string };
export type CrewRead = { posts: readonly CrewPost[]; next: number; skipped: number };

/** Synchronous and bounded: each call is one short transaction or one indexed read. Nothing waits in here. */
export interface CrewPort {
  /** The board of the job this task or workflow card belongs to, or null when it has none or it is off. */
  boardOf(member: { lane: string } | { card: number }): number | null;
  /** `key` makes a retry the same post. The caller wakes lanes after this returns. */
  post(board: number, author: CrewAuthor, input: CrewPostInput, key: string, now: Date): CrewPosted;
  /** Posts after `after`, oldest first, at most `limit` (capped at CREW_LIMITS.page). Direct messages between lanes are left out unless `reader` may see them. */
  read(board: number, reader: CrewAuthor, after: number, limit: number, filter?: { kinds?: readonly CrewKind[]; thread?: number }): CrewRead;
}
