import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { TjorchError } from "@tjorch/client";
import { copyDbFile } from "@tjorch/core";
import { checkMachine, serverOf } from "@tjorch/runner";
import { checkSetup } from "@tjorch/server";
import { dataDir, machineConfig, readConfig, readConfigFile } from "./config.js";
import { client, needCount, out, readOptions, UsageError } from "./context.js";

export const OPERATE = ["stop", "backup", "check"];

/** What whoever runs the server does with it, from the machine it runs on. */
export async function operateCommand(command: string, args: string[]): Promise<number> {
  const { positionals, values } = readOptions("tjorch", command, args, { "when-idle": { type: "string" } }, { stop: [0, "when-idle"], backup: [1], check: [0] });
  if (command === "stop") return stop(needCount(values["when-idle"], "when-idle") ?? 0);
  return command === "backup" ? backup(positionals[0]) : check();
}

async function stop(minutes: number): Promise<number> {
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

async function check(): Promise<number> {
  const dir = dataDir();
  const file = join(dir, "config.toml");
  const there = existsSync(file);
  const what = serverOf(dir) ? "the runner" : "the server";
  const { problems, notes } = serverOf(dir) ? await checkMachine(machineConfig(dir)) : await checkSetup({ dataDir: dir, ...(there ? readConfigFile(file) : readConfig({})) });
  if (!there) notes.unshift(`there is no ${file} yet; the first start writes one`);
  for (const note of notes) out(note);
  for (const { about, problem, stops } of problems) out(`${about}: ${problem}${stops ? "" : ` (${what} starts all the same)`}`);
  out(problems.some((p) => p.stops) ? `${what} would not start` : problems.length ? `${what} would start, but not everything would work` : "nothing is wrong");
  return problems.length ? 1 : 0;
}
