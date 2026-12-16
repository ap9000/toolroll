/**
 * The choices an agent never makes for its owner, in the words every planner and builder is given. Plans list any they
 * still guess at (contracts/plan.ts `ownerQuestions`); Toolroll asks them before anything is built.
 */
export const OWNER_CHOICES_RULE: readonly string[] = [
  "Some choices belong to the operator alone: fees, prices, commissions,",
  "payouts, refunds, spending limits, legal or privacy terms, who gets",
  "access, what customers are promised or shown, deleting or changing live",
  "data. Technical choices you can settle from the repository are yours.",
];
