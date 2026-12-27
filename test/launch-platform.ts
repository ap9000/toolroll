/** Exercise platform decisions in a serial test without starting an OS backend. */
export async function onLaunchPlatform<T>(platform: NodeJS.Platform, run: () => T | Promise<T>): Promise<T> {
  const saved = Object.getOwnPropertyDescriptor(process, "platform")!;
  try {
    Object.defineProperty(process, "platform", { ...saved, value: platform });
    return await run();
  } finally {
    Object.defineProperty(process, "platform", saved);
  }
}
