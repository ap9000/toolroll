import { z } from "zod";
import { CrewPathSchema, CrewPostInputSchema, CREW_LIMITS } from "../contracts/crew.js";

const id = z.int().positive(), cursor = z.int().nonnegative().default(0);
const page = { cursor, limit: id.max(CREW_LIMITS.page).default(20) };
const board = id, idempotencyKey = z.string().uuid();
const settings = { enabled: z.boolean(), idempotencyKey };
export const crewRequests = {
  "crew.board.list": z.strictObject({ thread: id, ...page, sweepCursor: cursor }),
  "crew.board.read": z.strictObject({ board, ...page, filter: z.enum(["all","decisions","failures","intents"]).default("all") }),
  "crew.board.thread": z.strictObject({ board, ...page, thread: id }),
  "crew.board.spend": z.strictObject({ board }),
  "crew.board.configure": z.union([z.strictObject({ board, ...settings }), z.strictObject({ sweep: id, ...settings })]),
  "crew.board.post": CrewPostInputSchema.omit({ replyTo: true }).extend({ board, idempotencyKey }),
  "crew.board.reply": CrewPostInputSchema.extend({ board, replyTo: id, idempotencyKey }),
  "crew.board.resolve": z.strictObject({ board, post: id, path: CrewPathSchema, body: CrewPostInputSchema.shape.body, idempotencyKey }),
  "crew.board.redirect": z.strictObject({ board, task: z.string(), run: id, note: z.string(), idempotencyKey }),
  "crew.board.stop": z.strictObject({ board, task: z.string(), run: id, idempotencyKey }),
  /** A note the agent never picked up, handed to it once more: `card` is the Lead's card that shows it. */
  "crew.note.again": z.strictObject({ card: id, idempotencyKey }),
  /** The person's answer in place of the one the Lead gave: `card` is the Lead's card that shows it. */
  "crew.answer.change": z.strictObject({ card: id, answer: z.string(), idempotencyKey }),
};
export type CrewRequest = { [K in keyof typeof crewRequests]: z.input<typeof crewRequests[K]> };

export type CrewPage = {
  posts: (import("../contracts/crew.js").CrewPost & { activeFiles: string[]; replies: number; settled?: boolean })[];
  next: number;
  skipped: number;
  members: { task: string; provider: string | null; run: number | null }[];
};
