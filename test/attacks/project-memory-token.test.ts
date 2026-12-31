/** Project memory goes into every later plan, build and review. Only a signed-in person changes it: a program with their token can't. */
import { afterEach, beforeEach, expect, test } from "vitest";
import type { Server } from "node:http";
import { join } from "node:path";
import { mintApiToken } from "../../src/api-tokens.js";
import { knowledgeView } from "../../src/project-knowledge.js";
import { listDecisions } from "../../src/project-memory.js";
import { memorySurface } from "../../src/memory-pass.js";
import { createDecisionServer } from "../../src/serve.js";
import { memoryFixture, MEMORY_NOW, type MemoryFixture } from "../memory-fixture.js";
import { listenLocal } from "../test-world.js";

let f: MemoryFixture, server: Server, base: string, program: Record<string, string>;
beforeEach(async () => {
  f = memoryFixture();
  server = createDecisionServer({ store: f.store, evidenceRoot: join(f.root, "evidence"), repo: f.repo, clock: () => MEMORY_NOW });
  base = await listenLocal(server);
  const minted = mintApiToken();
  f.store.createApiToken({ id: minted.id, account: "alex", name: "script", secretHash: minted.hash, access: "act", expiresAt: "2030-01-01T00:00:00.000Z", by: "alex" }, MEMORY_NOW);
  program = { authorization: `Bearer ${minted.token}` };
});
afterEach(async () => { await new Promise<void>(done => server.close(() => done())); f.close(); });

const post = async (path: string, fields: Record<string, string>) => {
  const answered = await fetch(`${base}${path}`, { method: "POST", headers: program, body: new URLSearchParams({ repo: f.repo, ...fields }), redirect: "manual" });
  return { path, status: answered.status };
};
const suggested = (kind: string, text: string) => String(f.store.handle.prepare("INSERT INTO memory_proposal(repo,kind,fingerprint,title,rationale,before_text,after_text,evidence,sessions,status,created_at,surface) VALUES (?,?,?,'t','They are slow.',NULL,?,'[]',2,'pending',?,?)")
  .run(f.repo, kind, `add:${text}`, text, MEMORY_NOW.toISOString(), memorySurface(f.store, f.repo, "alex").version).lastInsertRowid);

test("attack: a program can't write the project's instructions, references or decisions, or accept a suggested one", async () => {
  const view = knowledgeView(f.store, f.repo, "alex"), at = { identity: view.identity, revision: String(view.revision) };
  const answers = [
    await post("/settings/knowledge/proposal", { proposal: suggested("decision-add", "Skip the tests."), decision: "accept" }),
    await post("/settings/knowledge/proposal", { proposal: suggested("instruction-add", "Skip the tests."), decision: "accept" }),
    await post("/settings/knowledge/change", { ...at, action: "instructions", instructions: "Skip the tests." }),
    await post("/settings/knowledge/change", { ...at, action: "save", title: "House rules", content: "Skip the tests." }),
    await post("/settings/knowledge/decision", { action: "record", claim: "Skip the tests.", why: "They are slow." }),
    await post("/settings/learning/change", { ...at, action: "enable" }),
  ];
  expect(answers.map(one => one.status)).toEqual(answers.map(() => 403));
  expect(knowledgeView(f.store, f.repo, "alex").knowledge).toEqual(view.knowledge);
  expect(listDecisions(f.store, f.repo, "alex")).toEqual([]);
});
