import type { Docks } from "@tjorch/core";

/**
 * The dock new spaces begin with: the one the configuration names, or the one it was before, or the
 * only one there is. tjorch does not choose between several, and makes one only where there is none.
 */
export async function firstDock(docks: Pick<Docks, "list">, { named, before, create }: { named?: string; before?: string; create: () => Promise<string> }): Promise<string> {
  const there = docks.list().map((d) => d.id);
  const which = `There ${there.length === 1 ? "is" : "are"}: ${there.join(", ") || "none"}`;
  if (named !== undefined && !there.includes(named)) throw new Error(`there is no dock "${named}" on this machine, which the configuration names as the first one. ${which}`);
  if (named !== undefined) return named;
  if (before !== undefined && there.includes(before)) return before;
  if (there.length > 1) throw new Error(`say in which dock your tasks start, with dock = "<id>" in config.toml. ${which}`);
  return there[0] ?? (await create());
}
