/** Who last chose whether a job's agents share a chat. The person's choice stands until they change it or ask the Lead to. */
import { z } from "zod";
import type { Store } from "../store.js";
import { setupPrefix } from "../task-setup.js";

/** `turn` is the Lead's own reply that made the change, for itself or because the person asked. */
const crewPick = z.strictObject({ by: z.enum(["person", "lead"]), on: z.boolean(), turn: z.int().optional() });
export type CrewPick = z.infer<typeof crewPick>;

// Kept with the project's other saved choices, so deleting the project deletes it too.
const key = (repo: string, board: number) => setupPrefix(repo) + "crew:" + board;
export function crewPickOf(store: Store, repo: string, board: number): CrewPick | null {
  const raw = store.installationFact(key(repo, board));
  return raw ? crewPick.parse(JSON.parse(raw)) : null;
}
export function saveCrewPick(store: Store, repo: string, board: number, pick: CrewPick, now: Date) {
  store.handle.prepare("INSERT OR REPLACE INTO installation_fact(key,value,created_at) VALUES(?,?,?)")
    .run(key(repo, board), JSON.stringify(pick), now.toISOString());
}
export function forgetCrewPick(store: Store, repo: string, board: number) {
  store.handle.prepare("DELETE FROM installation_fact WHERE key=?").run(key(repo, board));
}
