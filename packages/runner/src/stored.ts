import { execFile } from "node:child_process";
import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import type { Sizes, StoredThere } from "@tjorch/core";

const DU_MS = 60_000;
const AT_ONCE = 100;

/**
 * What the output of turns and the worktrees below a data directory take, of each kind the largest `most` by name. The
 * worktrees are null if counting them took too long.
 */
export async function storedIn(dataDir: string, most = Infinity): Promise<StoredThere> {
  const [output, worktrees] = await Promise.all([outputIn(join(dataDir, "turns")), worktreesIn(join(dataDir, "worktrees"))]);
  const sizes = <Of>(found: Array<[Of, number]>): Sizes<Of> => ({ bytes: found.reduce((sum, [, bytes]) => sum + bytes, 0), largest: found.sort((a, b) => b[1] - a[1]).slice(0, most) });
  return { output: sizes(output), worktrees: worktrees && sizes(worktrees) };
}

/** By the number of the turn. */
async function outputIn(directory: string): Promise<Array<[number, number]>> {
  const turns = (await readdir(directory).catch(() => [])).flatMap((name) => /^(\d+)\.jsonl$/.exec(name)?.[1] ?? []).map(Number);
  const found: Array<[number, number]> = [];
  for (let from = 0; from < turns.length; from += AT_ONCE)
    found.push(...(await Promise.all(turns.slice(from, from + AT_ONCE).map(async (turn): Promise<[number, number]> => [turn, (await stat(join(directory, `${turn}.jsonl`)).catch(() => null))?.size ?? 0]))));
  return found;
}

/** By the name of the directory that a task has for its worktrees. What another user keeps to themself is not counted. */
async function worktreesIn(directory: string): Promise<Array<[string, number]> | null> {
  if (!(await readdir(directory).catch(() => [])).length) return [];
  const said = await new Promise<string | null>((resolve) =>
    // It says what it could count, also if it was not let in everywhere.
    execFile("nice", ["-n", "10", "du", "-k", "-d", "1", directory], { timeout: DU_MS, maxBuffer: 1e8 }, (err, stdout) => resolve(err?.signal || !stdout ? null : stdout)),
  );
  if (said === null) return null;
  return said.split("\n").flatMap((line): Array<[string, number]> => {
    const [, kb, path] = /^(\d+)\s+(.*)$/.exec(line) ?? [];
    return path && path !== directory ? [[path.slice(directory.length + 1), Number(kb) * 1024]] : [];
  });
}
