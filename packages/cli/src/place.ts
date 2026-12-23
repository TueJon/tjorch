import { resolve } from "node:path";
import type { NewTask } from "@tjorch/client";
import { UsageError } from "./context.js";

/** Options that say in which space a task lives, which docks it needs and what it writes. */
export const PLACE_OPTIONS = {
  space: { type: "string" },
  dock: { type: "string", multiple: true },
  writes: { type: "string", multiple: true },
  worktree: { type: "boolean" },
  base: { type: "string" },
  "read-only": { type: "boolean" },
} as const;

export const PLACE_NAMES = Object.keys(PLACE_OPTIONS) as Array<keyof typeof PLACE_OPTIONS>;

/** What the place options say; only what was given. */
export function readPlace(v: { space?: string; dock?: string[]; writes?: string[]; worktree?: boolean; base?: string; "read-only"?: boolean }): Pick<Partial<NewTask>, "space" | "docks" | "writes"> {
  if (v["read-only"] && (v.writes || v.worktree)) throw new UsageError("--read-only does not go together with --writes or --worktree");
  const writes = v["read-only"] ? [] : v.writes || v.worktree || v.base ? (v.writes ?? ["."]).map((directory) => ({ directory: resolve(directory), worktree: v.worktree, base: v.base })) : undefined;
  return { ...(v.space ? { space: v.space } : {}), ...(v.dock ? { docks: v.dock } : {}), ...(writes ? { writes } : {}) };
}
