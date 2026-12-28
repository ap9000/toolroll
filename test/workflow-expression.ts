import { runInNewContext } from "node:vm";

/** Fills each `${{ … }}` in a workflow's text as GitHub does. The operators used there mean the same in JavaScript. */
export function fillExpressions(text: string, context: { matrix: object; inputs?: object }): string {
  const format = (template: string, ...values: unknown[]) => template.replace(/\{(\d+)\}/g, (_, at: string) => String(values[Number(at)]));
  return text.replace(/\$\{\{(.*?)\}\}/g, (_, expression: string) => String(runInNewContext(expression, { inputs: {}, format, fromJSON: JSON.parse, ...context })));
}
