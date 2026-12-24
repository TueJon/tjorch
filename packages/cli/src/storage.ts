import type { StoredFor } from "@tjorch/client";
import { client, out, readOptions } from "./context.js";
import { table } from "./print.js";

const UNITS = ["kB", "MB", "GB", "TB"];

/** 340 kB, 25 MB, 1.2 GB: with one decimal below ten. */
function size(bytes: number): string {
  let value = bytes / 1000;
  let unit = 0;
  while (Math.abs(value) >= 999.5 && unit < UNITS.length - 1) {
    value /= 1000;
    unit++;
  }
  return `${unit === 0 || Math.abs(value) >= 9.95 ? Math.round(value) : value.toFixed(1)} ${UNITS[unit]}`;
}

const KINDS = ["database", "attachments", "output", "worktrees"] as const;
const sizes = (of: StoredFor) => KINDS.map((kind) => size(of[kind]));

/** `tjorch storage`: what is stored, for whom, and what would make room. */
export async function storageCommand(args: string[]): Promise<number> {
  readOptions("tjorch", "storage", args, {}, { storage: [0] });
  const s = await client().storage();
  out(`stored:       ${size(s.total)}${s.limit === null ? ", without a limit" : ` of ${size(s.limit)}`} (maxStorageGb in config.toml)`);
  out(`database:     ${size(s.database.bytes)}, of which ${size(s.database.free)} are free for new rows and do not count`);
  out(`attachments:  ${size(s.attachments)}`);
  out(`copies:       ${size(s.copies)}`);
  out(`disk:         ${size(s.disk.free)} of ${size(s.disk.bytes)} are free`);
  if (s.growth) out(`growth:       ${size(s.growth.bytes)} since ${s.growth.since}${s.growth.limitOn ? `; if it goes on like that, the limit is reached on ${s.growth.limitOn}` : ""}`);
  for (const { name, output, worktrees } of s.runners) {
    const has = output === null ? "was not connected when this was measured" : `${size(output)} of output and ${worktrees === null ? "worktrees that took too long to measure" : `${size(worktrees)} of worktrees`}, which do not count`;
    out(`${`runner ${name}:`.padEnd(13)} ${has}`);
  }
  if (s.spaces.length) {
    out("");
    table(["space", ...KINDS], s.spaces.map((of) => [of.space, ...sizes(of)]), 1);
  }
  if (s.tasks.length) {
    out("");
    table(["largest tasks", "space", ...KINDS], s.tasks.map((of) => [`${of.id} ${of.title ?? "(in a space you do not see)"}`, of.space, ...sizes(of)]), 2);
  }
  if (s.room.length) out("");
  for (const { setting, days, stored, output } of s.room) out(`${setting} = ${days} in config.toml would free ${[...(stored ? [size(stored)] : []), ...(output ? [`${size(output)} of output`] : [])].join(" and ")}`);
  return 0;
}
