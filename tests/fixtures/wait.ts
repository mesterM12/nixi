export async function waitFor<T>(
  read: () => T | Promise<T>,
  predicate: (value: T) => boolean,
  options: { timeout?: number; interval?: number; message?: string } = {},
): Promise<T> {
  const timeout = options.timeout ?? 25_000;
  const interval = options.interval ?? 50;
  const deadline = Date.now() + timeout;
  let value = await read();
  while (!predicate(value)) {
    if (Date.now() >= deadline)
      throw new Error(
        options.message ?? `Condition timed out after ${timeout}ms`,
      );
    await new Promise<void>((resolve) => setTimeout(resolve, interval));
    value = await read();
  }
  return value;
}
