/**
 * The tables behind what happens to a result after its agent finishes (docs/plans/fleet-follow-through.md). v155 adds
 * them and changes no saved row, so the updater's history check needs no rule for it.
 *
 * Every reader of these tables goes through `readingFleet`: a deploy reads with the candidate's code over the installed
 * runtime's file before this version's migration has run (as buildReviewOf does), and a missing table is simply nothing
 * to show. Writers run only in a process whose Store opened, and so migrated, the file.
 */
/** Who a finding's words are from. 'lead' (the lead drafted, a person confirmed) came after the first v155 builds, which
 * this build's v155 step widens in place (store.ts widenFindingSources). */



/** One read, or `fallback` when the file predates v155. Any other error is real and goes on. */
export function readingFleet<T>(read: () => T, fallback: T): T {
  try {
    return read();
  } catch (error) {
    if (/no such table: (finding|finding_answer|finding_event|finding_occurrence|review_pass|review_check_receipt|project_review_check|check_repair|evidence_pair|failing_first|provider_capture|task_plan_mode)\b|no such column: (tier|invariant_id|invariant_class|closure_state|bounces|escalation|verified_sha|verified_by_run|waived_run|waived_head|waived_scope_digest|follow_up_task|pass_kind|scope_digest)\b/.test(String(error))) return fallback;
    throw error;
  }
}
