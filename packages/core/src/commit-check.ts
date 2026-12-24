import type { CheckOnRunner } from "./checks.js";
import type { Runners } from "./runners.js";
import { CommandError } from "./types.js";

/**
 * The built-in check `git:commit`: true while `ref` in the repository `directory` is at `commit`.
 * Made for premises: an answer about a commit must not be applied to another one. The repository is
 * on the runner of the space.
 */
export const commitCheck = (runners: Pick<Runners, "ask">): CheckOnRunner => ({
  spaces: "*",
  validate({ directory, ref, commit }) {
    if (typeof directory !== "string" || typeof ref !== "string" || typeof commit !== "string" || commit.length < 7) throw new Error("it needs directory, ref and commit (at least 7 characters)");
  },
  async pollOn(runner, args) {
    const { directory, ref, commit } = args as { directory: string; ref: string; commit: string };
    try {
      const actual = await runners.ask(runner, "commit", { directory, ref });
      return { done: actual.startsWith(commit), evidence: { ref, commit: actual } };
    } catch (err) {
      if (err instanceof CommandError && err.code === "busy") return null;
      throw err;
    }
  },
});
