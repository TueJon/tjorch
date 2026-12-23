import { resolve } from "node:path";
import type { NewTask } from "@tjorch/client";
import { UsageError } from "./context.js";

/** Options that say where a task's instructions come from and what it writes. */
export const PLACE_OPTIONS = {
  context: { type: "string" },
  provider: { type: "string" },
  writes: { type: "string", multiple: true },
  worktree: { type: "boolean" },
  base: { type: "string" },
  "read-only": { type: "boolean" },
} as const;

export const PLACE_NAMES = Object.keys(PLACE_OPTIONS) as Array<keyof typeof PLACE_OPTIONS>;

/** What the place options say; only what was given. */
export function readPlace(v: { context?: string; provider?: string; writes?: string[]; worktree?: boolean; base?: string; "read-only"?: boolean }): Pick<Partial<NewTask>, "context" | "writes"> {
  if (v["read-only"] && (v.writes || v.worktree)) throw new UsageError("--read-only does not go together with --writes or --worktree");
  if (v.provider && !v.context) throw new UsageError(`--provider needs --context with a name "${v.provider}" knows`);
  const writes = v["read-only"] ? [] : v.writes || v.worktree || v.base ? (v.writes ?? ["."]).map((directory) => ({ directory: directory === "." ? "." : resolve(directory), worktree: v.worktree, base: v.base })) : undefined;
  return { ...(v.context ? { context: { provider: v.provider, ref: v.provider ? v.context : resolve(v.context) } } : {}), ...(writes ? { writes } : {}) };
}
