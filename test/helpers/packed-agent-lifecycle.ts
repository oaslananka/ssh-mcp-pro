import { setTimeout as sleep } from "node:timers/promises";

/** Preserve serial reads, the existing attempt budget and the original error. */
export function waitForFixture<T>(
  read: () => T | Promise<T>,
  yes: (value: T) => boolean,
  description: string,
): Promise<T> {
  async function attempt(remaining: number): Promise<T> {
    const value = await read();
    if (yes(value)) return value;
    await sleep(100);
    if (remaining === 1) {
      throw new Error("Fixture acceptance deadline exceeded: " + description);
    }
    return attempt(remaining - 1);
  }
  return attempt(200);
}

/** Stop only fixture-owned children, in launch order, without overlapping stops. */
export function stopFixtureChildren<T>(
  children: readonly T[],
  stop: (child: T) => Promise<void>,
): Promise<void> {
  return children.reduce<Promise<void>>(
    (previous, child) => previous.then(() => stop(child)),
    Promise.resolve(),
  );
}
