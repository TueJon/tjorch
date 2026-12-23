import type { CheckProvider } from "@tjorch/plugin-api";
import { outputOf } from "./user.js";

/**
 * The built-in check `git:commit`: true while `ref` in the repository `directory` is at `commit`.
 * Made for premises: an answer about a commit must not be applied to another one.
 */
export const gitCommitCheck: CheckProvider = {
  spaces: "*",
  validate({ directory, ref, commit }) {
    if (typeof directory !== "string" || typeof ref !== "string" || typeof commit !== "string" || commit.length < 7) throw new Error("it needs directory, ref and commit (at least 7 characters)");
  },
  async poll(args) {
    const { directory, ref, commit } = args as { directory: string; ref: string; commit: string };
    // The repository may belong to the user the agents run as. Looking up a name in it runs nothing that lies there.
    const actual = (await outputOf(null, "git", ["-c", "safe.directory=*", "-C", directory, "rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`])).trim();
    return { done: actual.startsWith(commit), evidence: { ref, commit: actual } };
  },
};
