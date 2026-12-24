import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { storedIn } from "../src/index.js";

const home = () => mkdtempSync(join(tmpdir(), "tjorch-stored-"));

it("counts the output of each turn and the worktrees of each task, and nothing else", async () => {
  const dir = home();
  for (const path of ["turns/3.jsonl.d", "worktrees/task-1/api/deep", "worktrees/task-2-1/web"]) mkdirSync(join(dir, path), { recursive: true });
  for (const [path, bytes] of [["turns/1.jsonl", 100], ["turns/2.jsonl", 300], ["turns/12.jsonl", 200], ["turns/2.jsonl.tmp", 5000], ["turns/notes", 5000], ["runner.db", 5000], ["worktrees/task-1/api/deep/file", 100_000], ["worktrees/task-2-1/web/file", 300_000]] as const)
    writeFileSync(join(dir, path), "x".repeat(bytes));

  const { output, worktrees } = await storedIn(dir);
  expect(output).toEqual({ bytes: 600, largest: [[2, 300], [12, 200], [1, 100]] });
  expect(worktrees!.largest.map(([name]) => name)).toEqual(["task-2-1", "task-1"]);
  const [large, small] = worktrees!.largest.map(([, bytes]) => bytes) as [number, number];
  expect(large).toBeGreaterThanOrEqual(300_000);
  expect(small).toBeGreaterThanOrEqual(100_000);
  expect(worktrees!.bytes).toBe(large + small);

  // The sums are of all of them, also if only the largest are named.
  expect(await storedIn(dir, 1)).toEqual({ output: { bytes: 600, largest: [[2, 300]] }, worktrees: { bytes: large + small, largest: [["task-2-1", large]] } });
});

it("is nothing where no turn has run yet", async () => {
  expect(await storedIn(home())).toEqual({ output: { bytes: 0, largest: [] }, worktrees: { bytes: 0, largest: [] } });
});
