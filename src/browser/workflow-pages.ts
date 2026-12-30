/** Reading a workflow review page by page. Apart from workflow-draft.tsx, so a page without a draft never loads its layout. */
import type { WorkflowDraft } from "../contracts/workflow-draft.js";
import type { WorkflowReview } from "../workflow-start.js";

export type DraftReview = WorkflowReview & { drawing?: WorkflowDraft };
type Page = { ok: true; data: WorkflowReview } | { ok: false };
export class Changed extends Error { constructor() { super("This draft changed while it was opening. Review it again."); } }

/** Reads a review to its end. Its terms come in pages, and only the last one can be approved, so nothing is shown before
 * every page is here and belongs to the same draft. */
export async function wholeReview(first: WorkflowReview, more: (cursor: { page: number; key: string }) => Promise<Page>): Promise<DraftReview | null> {
  if (first.source === undefined) return first;
  const lines: string[] = [];
  let page = first, source = "";
  for (let index = 1; ; index++) {
    if (page.digest !== first.digest || page.stamp !== first.stamp || page.source === undefined) throw new Changed();
    lines.push(...page.lines);
    source += page.source;
    if (!page.next) break;
    if (index > 128 || page.next.page !== index || page.nonce) throw new Changed();
    const reply = await more(page.next);
    if (!reply.ok) return null;
    page = reply.data;
  }
  return { ...page, ...(first.workflowDraft && { workflowDraft: first.workflowDraft }), lines, drawing: JSON.parse(source) as WorkflowDraft };
}
