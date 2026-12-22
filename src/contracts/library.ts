import { z } from "zod";
import { LIBRARY_KINDS } from "./library-types.js";

export const libraryQuery = z.object({
  q: z.string().trim().max(200).optional(),
  project: z.string().max(100).regex(/^[a-zA-Z0-9_-]+$/).optional(),
  kind: z.enum(Object.keys(LIBRARY_KINDS) as (keyof typeof LIBRARY_KINDS)[]).optional(),
  maker: z.enum(["me","person","agent"]).optional(),
  state: z.enum(["active","archived","unavailable"]).optional(),
  updated: z.enum(["day","week","month"]).optional(),
  offset: z.coerce.number().int().min(0).max(1_000_000).optional(),
});
