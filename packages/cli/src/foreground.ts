import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { UsageError } from "./context.js";

/** Where the `tjorch` command is, for the PATH of the agents. */
export const binDir = resolve(dirname(fileURLToPath(import.meta.url)), "../bin");

/**
 * Runs something in this process until it is told to stop. The signal handlers are in place before it starts, so that a
 * stop in the middle of that is orderly too.
 */
export async function untilStopped<T extends { close(): Promise<void>; stopRequested?: Promise<void> }>(start: () => Promise<T>, started: (running: T) => void): Promise<number> {
  let running: T | undefined;
  let stopping = false;
  let finished!: () => void;
  const done = new Promise<void>((r) => (finished = r));
  const shutdown = () => {
    if (stopping) return;
    stopping = true;
    process.stdout.write("stopping running turns…\n");
    if (running) void running.close().then(finished);
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
  running = await start().catch((err: Error) => {
    // What is wrong with the machine is said in one line; a mistake of tjorch keeps its stack.
    throw err.constructor === Error ? new UsageError(err.message) : err;
  });
  if (stopping) return await running.close(), 0;
  started(running);
  void running.stopRequested?.then(shutdown);
  await done;
  return 0;
}
