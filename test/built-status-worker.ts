/** Run the console's sign-in helper as an installed Toolroll does: already built. From source it is compiled on every
 * start, which on a loaded machine can take the helper's whole 3 s. Vitest's ensure-build checks dist before collection.
 * Use: vi.mock("node:child_process", async original => builtStatusWorker(await original())). */
export function builtStatusWorker(tools: typeof import("node:child_process")): typeof import("node:child_process") {
  const fork = ((file: string | URL, args: string[], options: import("node:child_process").ForkOptions) =>
    String(file).endsWith("/src/status-worker-child.ts")
      ? tools.fork(new URL("../dist/status-worker-child.js", file), args, { ...options, execArgv: [] })
      : tools.fork(file, args, options)) as typeof tools.fork;
  return { ...tools, fork };
}
