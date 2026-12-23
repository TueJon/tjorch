import { existsSync } from "node:fs";
import { basename } from "node:path";
import { canonicalDirectory, person, service, type Actor, type Docks, type NewSpace, type Space } from "../src/index.js";

/** Directories in the place of docks: each one is a dock, known by its path. */
export const directoryDocks = <T extends Partial<Docks> & { first?: string }>(other: T = {} as T): Docks & T => ({
  list: () => [],
  find: (id: string) => (existsSync(id) ? { id, title: basename(id), directory: canonicalDirectory(id), attachable: true } : undefined),
  open: async (dock: string) => ({ directory: canonicalDirectory(dock) }),
  command: async (cwd: string | null, { command, args }: { command: string; args: string[] }) => ({ command, args, cwd: cwd!, env: {} }),
  ...other,
});

/** The space of jo and kim whose tasks start in a directory. */
export function spaceAt(engine: { operator: string; spaces: { list(by: Actor): Space[]; create(space: NewSpace, by: Actor): Space } }, directory: string): string {
  const known = engine.spaces.list(service("test")).find((s) => s.owner === null && s.dock === directory);
  return (known ?? engine.spaces.create({ title: "ws", dock: directory, members: ["jo", "kim"] }, person(engine.operator))).id;
}
