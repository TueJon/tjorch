/**
 * Waits for something a plugin does, but not for ever. A call that never returns counts as failed
 * after `ms`; whatever it still does then is not waited for.
 */
export function within<T>(work: T | Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout;
  const limit = new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error(`${what} did not answer within ${ms / 1000} seconds`)), ms)));
  return Promise.race([work, limit]).finally(() => clearTimeout(timer));
}

/**
 * Does something that has to happen in the database, however long the database takes to accept it
 * (another process holds its lock, the disk is full). Giving up would leave a state that nothing
 * corrects.
 */
export async function insist(what: string, command: () => void, log: (message: string) => void = () => {}): Promise<void> {
  for (let wait = 250; ; wait = Math.min(wait * 2, 10_000)) {
    try {
      return command();
    } catch (err) {
      log(`${what}, trying again: ${(err as Error).message}`);
      await new Promise((r) => setTimeout(r, wait).unref());
    }
  }
}
