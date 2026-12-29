export const CLAUDE_EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;

export function claudeEfforts<T extends string>(model: string, levels: readonly T[]): readonly T[] {
  return /^(?:claude-)?haiku(?:-|$)/i.test(model) ? levels.slice(0, 3) : levels;
}

/** An effort level as a person reads it: "Extra high", never "xhigh". */
export function effortWords(effort: string): string {
  return effort === "xhigh" ? "Extra high" : effort.charAt(0).toUpperCase() + effort.slice(1);
}
