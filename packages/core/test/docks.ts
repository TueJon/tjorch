import { existsSync } from "node:fs";
import { basename } from "node:path";
import { canonicalDirectory, checkoutAt } from "../../runner/src/checkouts.js";
import { person, service, type Actor, type Docks, type Engine, type NewSpace, type NewTask, type Space, type Task } from "@tjorch/core";

export const lookedAt = (directories: string[]) => new Map(directories.map((directory) => [directory, checkoutAt(directory)]));
/** Creates a task as the API does, which asks about its directories first. */
export const createTask = (engine: Engine, input: NewTask & { automationId?: number }, by: Actor): Task => engine.createTask(input, by, lookedAt(engine.directoriesOf(input, by).directories));
/** Moves a task as the API does. */
export const move = (engine: Engine, id: number, to: { space: string; docks?: string[] }, by: Actor): Task => engine.move(id, to, by, lookedAt(engine.docksOfMove(engine.getTask(id), engine.spaces.get(to.space)).directories));

/** Directories in the place of docks: each one is a dock, known by its path. */
export const directoryDocks = <T extends Partial<Docks> & { first?: string }>(other: T = {} as T): Docks & T => ({
  list: () => [],
  find: (id: string) => (existsSync(id) ? { id, title: basename(id), directory: canonicalDirectory(id), attachable: true } : undefined),
  open: async (dock: string) => ({ directory: canonicalDirectory(dock) }),
  command: async (cwd: string, { command, args }: { command: string; args: string[] }) => ({ command, args, cwd, env: {} }),
  ...other,
});

/** The space of jo and kim whose tasks start in a directory. */
export function spaceAt(engine: { operator: string; spaces: { list(by: Actor): Space[]; create(space: NewSpace, by: Actor): Space } }, directory: string): string {
  const known = engine.spaces.list(service("test")).find((s) => s.owner === null && s.dock === directory);
  return (known ?? engine.spaces.create({ title: "ws", dock: directory, members: ["jo", "kim"] }, person(engine.operator))).id;
}
