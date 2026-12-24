import { isAbsolute, resolve } from "node:path";
import type { NewTask, TjorchClient } from "@tjorch/client";
import { identityAt, isServerHome } from "@tjorch/runner";
import { agentsElsewhere, dataDir } from "./config.js";
import { UsageError } from "./context.js";

/** Options that say in which space a task lives, which docks it needs and what it writes. */
export const PLACE_OPTIONS = {
  space: { type: "string" },
  dock: { type: "string", multiple: true },
  writes: { type: "string", multiple: true },
  worktree: { type: "boolean" },
  "in-place": { type: "boolean" },
  base: { type: "string" },
  "read-only": { type: "boolean" },
  runner: { type: "string" },
} as const;

export const PLACE_NAMES = Object.keys(PLACE_OPTIONS) as Array<keyof typeof PLACE_OPTIONS>;

/** Whether a task gets a worktree of its own; undefined leaves it to the space. */
export function readWorktree(v: { worktree?: boolean; "in-place"?: boolean }): boolean | undefined {
  if (v.worktree && v["in-place"]) throw new UsageError("--worktree and --in-place are opposites");
  return v.worktree ? true : v["in-place"] ? false : undefined;
}

interface PlaceValues {
  space?: string;
  dock?: string[];
  writes?: string[];
  worktree?: boolean;
  "in-place"?: boolean;
  base?: string;
  "read-only"?: boolean;
  runner?: string;
}

/** What the place options say; only what was given. An agent types paths of the machine it works on, and so does whoever sits at it. */
export function readPlace(v: PlaceValues): Pick<Partial<NewTask>, "space" | "docks" | "writes"> {
  if (v["read-only"] && (v.writes || v.worktree || v["in-place"])) throw new UsageError("--read-only does not go together with --writes, --worktree or --in-place");
  const worktree = readWorktree(v);
  const directories = v.writes ?? (worktree !== undefined || v.base ? ["."] : undefined);
  const writes = v["read-only"] ? [] : directories?.map((directory) => ({ directory: resolve(directory), worktree, base: v.base }));
  return { ...(v.space ? { space: v.space } : {}), ...(v.dock ? { docks: v.dock } : {}), ...(writes ? { writes } : {}) };
}

/** The machine with agents a person types commands on, as the server knows it, or null if none work here. */
async function machineHere(api: TjorchClient): Promise<string | null> {
  const dir = dataDir();
  if (isServerHome(dir)) return agentsElsewhere(dir) ? null : ((await api.runners()).runners.find(({ builtIn }) => builtIn)?.id ?? null);
  return identityAt(dir, ({ id, paired }) => (paired ? id : null));
}

/**
 * The same for a person, with the machine the directories are on, so that the server refuses them for a space that works
 * on another one. `always`: when nothing is said about them, it is the one the command is typed in; where no agents work,
 * and with `--runner`, that is left to the space.
 */
export async function placeHere(api: TjorchClient, v: PlaceValues, always: boolean): Promise<Pick<Partial<NewTask>, "space" | "docks" | "writes" | "runner">> {
  const place = readPlace(v);
  if (place.writes ? !place.writes.length : !always) return { ...place, runner: v.runner };
  const runner = v.runner ?? (await machineHere(api)) ?? undefined;
  if (runner !== undefined && v.runner === undefined) return { ...place, writes: place.writes ?? [{ directory: process.cwd() }], runner };
  const relative = v.writes ? !v.writes.every((d) => isAbsolute(d)) : !!place.writes;
  if (relative) throw new UsageError("the agents work on another machine; name the directory over there with its whole path: --writes <dir>");
  return { ...place, runner };
}
