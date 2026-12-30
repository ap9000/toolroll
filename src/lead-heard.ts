/** Results that hold only Toolroll's own ids and words. Any other result may hold text an agent, a file or a page wrote
 * (lead-heard.test.ts asks for a decision on every new tool). */
export const OWN_RESULTS: ReadonlySet<string> = new Set(["find_tools", "propose_steer", "propose_task_action"]);

/** Single quotes at a word boundary count as quotation marks, unlike apostrophes in contractions. */
export const quotedOrPasted = (words: string): boolean => /[\r\n"“”„«»`>‘]|(?:^|[^\p{L}\p{N}])'|['’](?![\p{L}\p{N}])/u.test(words);

export class LeadHeard {
  /** Includes the opening context and every later result. */
  read: boolean;
  /** The message itself is the person's, not an imported item's. */
  ownWords: boolean;
  /** `unknown`: nothing is known about this reply, so it counts as having read something. */
  constructor(unknown = false) { this.read = unknown; this.ownWords = !unknown; }

  /** What one finished call gave back. */
  result(call: { name: string; args: Record<string, unknown> }): void {
    if (!OWN_RESULTS.has(call.name)) this.read = true;
  }
}
