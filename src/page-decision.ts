import { pageParts, plainPreview, type PageRecord } from "./contracts/canvas-page.js";
import { getDecision, recordDecision, retireDecision } from "./project-memory.js";
import { asReadOnlyRequest } from "./read-only-request.js";
import type { Store } from "./store.js";
import { TEXT_LIMITS } from "./text-limits.js";

// Keep the previous id outside the checkout. A file must never be able to nominate
// an unrelated decision to replace. The recent decisions list is bounded.
export function pageDecision(store: Store, repo: string, project: string, actor: string, now: Date, page: PageRecord) {
  const sourceRef = "/canvas/" + page.slug + "?project=" + project;
  const key = "page-decision:" + sourceRef;
  const id = store.installationFact(key);
  const { title, chosen_option: choice, rationale } = page.frontmatter;
  // Use the same physical project identity as Page reads, without spawning Git
  // inside the write transaction. The memory writers enforce actor and access.
  asReadOnlyRequest(() => {
    const prior = id && getDecision(store, repo, actor, Number(id));
    if (id && (!prior || prior.sourceRef !== sourceRef)) throw Error("Decision unavailable");
    const supersedes = prior && prior.status === "active" ? prior.id : null;
    if (!choice) {
      if (supersedes) retireDecision(store, { repo, actor, id: supersedes, reason: "Reopened in Canvas." }, now);
      return;
    }
    const option = pageParts(page.body).options.find(o => o.key === choice);
    if (!option) throw Error("Option unavailable");
    const label = option.title || plainPreview(option.body, 120);
    const answer = "Chose " + choice + (label ? " — " + label : "");
    const claim = title + " — " + answer;
    const saved = recordDecision(store, { repo, actor, draft: {
      claim: Buffer.byteLength(claim) <= TEXT_LIMITS.decisionClaimBytes ? claim : "Chose " + choice + " in " + page.slug,
      why: [title, answer, rationale, "Page version " + page.digest].join("\n"),
      sourceKind: "manual", sourceRef, supersedes,
    } }, now);
    store.handle.prepare("INSERT OR REPLACE INTO installation_fact(key,value,created_at) VALUES(?,?,?)")
      .run(key, String(saved.id), now.toISOString());
  });
}
