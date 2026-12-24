import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { TjorchError } from "@tjorch/client";
import { copyDbFile } from "@tjorch/core";
import { dataDir } from "./config.js";
import { client, needCount, out, readOptions, server, UsageError } from "./context.js";

export const OPERATE = ["stop", "backup"];

/** What whoever runs the server does with it, from the machine it runs on. */
export async function operateCommand(command: string, args: string[]): Promise<number> {
  const { positionals, values } = readOptions("tjorch", command, args, { "when-idle": { type: "string" } }, { stop: [0, "when-idle"], backup: [1] });
  if (command === "stop") return stop(needCount(values["when-idle"], "when-idle") ?? 0);
  return backup(positionals[0]);
}

async function stop(minutes: number): Promise<number> {
  const { url, login } = server();
  if (login) throw new UsageError(`the server at ${url} is stopped on the machine it runs on; \`tjorch runner stop\` ends what runs on this one`);
  const api = client();
  const { startedAt } = await api.status();
  const { activeTurns } = await api.stop(minutes);
  out(activeTurns && minutes ? `no turn starts any more; the server stops when the ${activeTurns} running have ended, in ${minutes} minutes at the latest` : "the server stops");
  // It is gone when it does not answer, or when somebody else has started it again already.
  const gone = () => api.status().then((s) => s.startedAt !== startedAt, (err: unknown) => err instanceof TjorchError && err.code === "unreachable");
  while (!(await gone())) await new Promise((r) => setTimeout(r, 300));
  out("stopped");
  return 0;
}

function backup(file: string | undefined): number {
  if (!file) throw new UsageError("`tjorch backup` needs the file to write");
  const target = resolve(file);
  if (existsSync(target)) throw new UsageError(`${target} exists already`);
  try {
    copyDbFile(join(dataDir(), "tjorch.db"), target);
  } catch (err) {
    throw new UsageError(`no copy was made: ${(err as Error).message}`);
  }
  out(target);
  return 0;
}
