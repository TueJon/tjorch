import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { CheckProvider } from "@tjorch/plugin-api";

/**
 * The built-in check `git:commit`: true while `ref` in the repository `directory` is at `commit`.
 * Made for premises: an answer about a commit must not be applied to another one.
 */
export const gitCommitCheck: CheckProvider = {
  async poll({ directory, ref, commit }) {
    if (typeof directory !== "string" || typeof ref !== "string" || typeof commit !== "string" || commit.length < 7) throw new Error("git:commit needs directory, ref and commit (at least 7 characters)");
    const { stdout } = await promisify(execFile)("git", ["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`], { cwd: directory });
    const actual = stdout.trim();
    return { done: actual.startsWith(commit), evidence: { ref, commit: actual } };
  },
};
