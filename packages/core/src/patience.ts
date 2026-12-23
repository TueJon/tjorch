import { databaseFails } from "./mend.js";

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
 * corrects. `again` says after which errors another try makes sense.
 */
export async function insist<T>(what: string, command: () => T, log: (message: string) => void = () => {}, again: (err: unknown) => boolean = () => true): Promise<T> {
  for (let wait = 250; ; wait = Math.min(wait * 2, 10_000)) {
    try {
      return command();
    } catch (err) {
      if (!again(err)) throw err;
      log(`${what}, trying again: ${(err as Error).message}`);
      await new Promise((r) => setTimeout(r, wait).unref());
    }
  }
}

/** The same for what follows from something that has happened and cannot be asked for again. Any other error is the caller's. */
export const untilStored = <T>(what: string, command: () => T, log?: (message: string) => void): Promise<T> => insist(what, command, log, databaseFails);
