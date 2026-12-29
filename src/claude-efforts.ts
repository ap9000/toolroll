export const CLAUDE_EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;

export function claudeEfforts<T extends string>(model: string, levels: readonly T[]): readonly T[] {
  return /^(?:claude-)?haiku(?:-|$)/i.test(model) ? levels.slice(0, 3) : levels;
}
